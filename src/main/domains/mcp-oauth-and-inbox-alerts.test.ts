import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeBase64Url, openPushNotification, type SealedPushEnvelope } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { HostError, type Execution, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateRunNotification } from '../desktop/notification-policy';
import { consumeRunMcpAuthRequired } from '../policy/run-guardrails';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID, type RemoteDeviceRecord, REMOTE_DEVICES_TABLE } from '../remote';
import { createRemoteAclEnforcer } from '../remote/acl';
import { createRemotePushService } from '../remote/push';
import { openWorkspace } from '../storage/sqlite';
import { createUnifiedInbox } from './inbox';
import { createMcp, type DomainSecrets } from './mcp';
import {
  buildTokenRequest,
  McpOAuthManager,
  selectTokenEndpointAuthMethod,
  type OAuthSecrets,
  type StoredOAuthGrant,
} from './mcp-oauth';
import { executeMcpTool } from './tools/mcp-runner';

function createMemorySecrets(): OAuthSecrets & DomainSecrets & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

test('selectTokenEndpointAuthMethod and buildTokenRequest support none, client_secret_post, and client_secret_basic', () => {
  assert.equal(selectTokenEndpointAuthMethod(undefined), 'none');
  assert.equal(selectTokenEndpointAuthMethod([]), 'none');
  assert.equal(selectTokenEndpointAuthMethod(['client_secret_basic', 'none']), 'none');
  assert.equal(selectTokenEndpointAuthMethod(['client_secret_basic', 'client_secret_post']), 'client_secret_post');
  assert.equal(selectTokenEndpointAuthMethod(['client_secret_basic']), 'client_secret_basic');
  assert.equal(selectTokenEndpointAuthMethod(['private_key_jwt']), 'none');

  // client_secret_basic sends RFC 6749 URL-encoded Basic Auth header and omits client_secret from body.
  const basicReq = buildTokenRequest('client_secret_basic', {
    clientId: 'client:id+1',
    clientSecret: 'sec/ret=2',
    formFields: { grant_type: 'authorization_code', code: 'abc' },
  });
  const expectedBasic = Buffer.from(
    `${encodeURIComponent('client:id+1')}:${encodeURIComponent('sec/ret=2')}`,
    'utf8',
  ).toString('base64');
  assert.equal(basicReq.headers.Authorization, `Basic ${expectedBasic}`);
  const basicForm = new URLSearchParams(basicReq.body);
  assert.equal(basicForm.get('grant_type'), 'authorization_code');
  assert.equal(basicForm.get('code'), 'abc');
  assert.equal(basicForm.get('client_secret'), null);

  // client_secret_post sends client_id and client_secret in form body without Basic Auth header.
  const postReq = buildTokenRequest('client_secret_post', {
    clientId: 'post-client',
    clientSecret: 'post-secret',
    formFields: { grant_type: 'refresh_token', refresh_token: 'rt-1' },
  });
  assert.equal(postReq.headers.Authorization, undefined);
  const postForm = new URLSearchParams(postReq.body);
  assert.equal(postForm.get('client_id'), 'post-client');
  assert.equal(postForm.get('client_secret'), 'post-secret');
  assert.equal(postForm.get('refresh_token'), 'rt-1');

  // Public `none` sends only client_id when no secret exists, and attaches secret via post if server issued one.
  const publicReq = buildTokenRequest('none', {
    clientId: 'pub-client',
    formFields: { grant_type: 'authorization_code', code: 'xyz' },
  });
  assert.equal(publicReq.headers.Authorization, undefined);
  assert.equal(new URLSearchParams(publicReq.body).get('client_id'), 'pub-client');
  assert.equal(new URLSearchParams(publicReq.body).get('client_secret'), null);

  const secretFallbackReq = buildTokenRequest('none', {
    clientId: 'pub-client',
    clientSecret: 'unexpected-secret',
    formFields: { grant_type: 'authorization_code', code: 'xyz' },
  });
  assert.equal(new URLSearchParams(secretFallbackReq.body).get('client_secret'), 'unexpected-secret');
});

test('McpOAuthManager negotiates client_secret_basic, reuses DCR client across flows, refreshes via Basic Auth, and clears cache on invalid_client', async () => {
  let registerCount = 0;
  let lastDcrMethod: string | undefined;
  let failNextTokenWithInvalidClient = false;
  const seenTokenAuthHeaders: Array<string | undefined> = [];
  const seenTokenBodies: string[] = [];

  const asServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      const origin = `http://127.0.0.1:${(asServer.address() as { port: number }).port}`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && url.pathname === '/register') {
        registerCount++;
        const parsed = JSON.parse(body) as { token_endpoint_auth_method?: string };
        lastDcrMethod = parsed.token_endpoint_auth_method;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            client_id: `dyn-client-${registerCount}`,
            client_secret: `dyn-secret-${registerCount}`,
            token_endpoint_auth_method: 'client_secret_basic',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        seenTokenAuthHeaders.push(req.headers.authorization);
        seenTokenBodies.push(body);
        if (failNextTokenWithInvalidClient) {
          failNextTokenWithInvalidClient = false;
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        const form = new URLSearchParams(body);
        const isRefresh = form.get('grant_type') === 'refresh_token';
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            access_token: isRefresh ? 'refreshed-access-token' : 'initial-access-token',
            refresh_token: 'rt-basic-1',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => asServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (asServer.address() as { port: number }).port;
  const secrets = createMemorySecrets();
  const oauth = new McpOAuthManager(secrets, undefined, undefined, 0);

  try {
    // 1. First flow performs DCR with negotiated `client_secret_basic`.
    const flow1 = await oauth.startFlow({
      serverId: 'srv-basic',
      url: `http://127.0.0.1:${port}/mcp`,
      oauthRef: 'oauth-grant:srv-basic',
    });
    assert.equal(registerCount, 1);
    assert.equal(lastDcrMethod, 'client_secret_basic');
    assert.ok(secrets.map.has('mcp-oauth-client:srv-basic'));

    // Complete callback and verify Basic Auth header + persisted grant method.
    const authUrl1 = new URL(flow1.authorizeUrl);
    const state1 = authUrl1.searchParams.get('state')!;
    const cbRes1 = await fetch(`${flow1.redirectUri}?code=code-1&state=${encodeURIComponent(state1)}`);
    assert.equal(cbRes1.status, 200);
    await cbRes1.text();

    const expectedHeader1 = `Basic ${Buffer.from('dyn-client-1:dyn-secret-1').toString('base64')}`;
    assert.equal(seenTokenAuthHeaders[0], expectedHeader1);
    assert.equal(new URLSearchParams(seenTokenBodies[0]).get('client_secret'), null);

    const storedGrant = JSON.parse(secrets.map.get('oauth-grant:srv-basic')!) as StoredOAuthGrant;
    assert.equal(storedGrant.tokenEndpointAuthMethod, 'client_secret_basic');

    // 2. Forced token refresh reuses `client_secret_basic` via Basic Auth.
    const refreshed = await oauth.getValidAccessToken('srv-basic', 'oauth-grant:srv-basic', true, true);
    assert.equal(refreshed, 'refreshed-access-token');
    assert.equal(seenTokenAuthHeaders[1], expectedHeader1);
    assert.equal(new URLSearchParams(seenTokenBodies[1]).get('client_secret'), null);

    // 3. Second startFlow with identical issuer + redirectUri reuses cached DCR client without re-registering.
    const callbackPort = Number(new URL(flow1.redirectUri).port);
    const oauthReuse = new McpOAuthManager(secrets, undefined, undefined, callbackPort);
    try {
      const flow2 = await oauthReuse.startFlow({
        serverId: 'srv-basic',
        url: `http://127.0.0.1:${port}/mcp`,
        oauthRef: 'oauth-grant:srv-basic',
      });
      assert.equal(registerCount, 1, 'identical issuer + redirectUri + authMethod must reuse cached DCR client');

      // 4. Token exchange returning invalid_client evicts the cached DCR client.
      failNextTokenWithInvalidClient = true;
      const state2 = new URL(flow2.authorizeUrl).searchParams.get('state')!;
      const cbRes2 = await fetch(`${flow2.redirectUri}?code=code-2&state=${encodeURIComponent(state2)}`);
      assert.equal(cbRes2.status, 200);
      await cbRes2.text();
      assert.equal(secrets.map.has('mcp-oauth-client:srv-basic'), false, 'invalid_client must clear cached DCR client');
    } finally {
      oauthReuse.close();
    }
  } finally {
    oauth.close();
    await new Promise<void>((resolve) => asServer.close(() => resolve()));
  }
});

test('MCP_AUTH_REQUIRED/EXPIRED flows into run.result, Unified Inbox Your call, and Sealed Mobile Push, and auto-clears on signed_in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mcp-auth-inbox-'));
  const store = openWorkspace(join(dir, 'tidehand.db'));
  const secrets = createMemorySecrets();

  try {
    store.put(STORE_TABLES.bots, { id: 'bot-1', version: 1, name: 'Ops Bot', archived: false });
    const mcp = createMcp(store, secrets);

    // Register an enabled HTTP OAuth MCP server without signed-in tokens so invoke throws MCP_AUTH_REQUIRED.
    const created = (await mcp.handlers['tools.save']!({
      name: 'Linear Workspace',
      transport: 'http',
      url: 'https://mcp.example.com/sse',
      authKind: 'oauth',
      enabled: true,
    })) as { id: string; version: number };

    // Seed a cached tool on the server so mcp.find resolves it.
    const serverRow = store.get<Item>(STORE_TABLES.mcp_servers, created.id)!;
    store.put(STORE_TABLES.mcp_servers, {
      ...serverRow,
      status: 'ready',
      tools: [
        {
          name: 'list_issues',
          qualifiedName: 'mcp_linear_list_issues',
          description: 'List issues',
          inputSchema: { type: 'object', properties: {} },
          schemaDigest: 'sha-1',
        },
      ],
    });

    const runRecord: Run = {
      id: 'run-auth-1',
      version: 1,
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
      steps: [],
      request: {
        requestId: 'req-auth-1',
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'schedule',
        target: { sessionId: 'sess-1' },
      },
    };
    store.put(STORE_TABLES.runs, runRecord);

    const execution = {
      run: runRecord,
      prepared: {
        system: '',
        messages: [],
        tools: [],
        metadata: {},
      },
      signal: new AbortController().signal,
      delta() {},
      step() {},
      phase() {},
      ask: async () => ({}),
    } as unknown as Execution;

    await assert.rejects(
      () =>
        executeMcpTool({
          store,
          mcp,
          execution,
          ctx: {
            run: runRecord,
            allowHostMcpAndCua: true,
            permissionPolicy: 'trusted',
            trustedAutoApprove: true,
            nonOwnerRun: false,
            isGroupChannel: false,
            isNativeGroupChat: false,
            isReadOnlyHeartbeat: false,
            workspace: { policy: 'trusted', allowWorkspaceWrite: true },
            directApplyAllowed: true,
          },
          name: 'mcp_linear_list_issues',
          input: {},
          intent() {},
          approve: async () => {},
          enforceLive() {},
          validateMcpTargetPrepared() {},
          isMcpServerOptedOut: () => false,
          hasExplicitMcpGrant: () => true,
          mcpToolSecurityStamp: () => ['stamp'],
        }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MCP_AUTH_REQUIRED' &&
        (err.details?.mcpAuthRequired as { serverId?: string } | undefined)?.serverId === created.id,
    );

    // 1. Staged guardrail notice attaches structured mcpAuthRequired to settled Run.
    const staged = consumeRunMcpAuthRequired(store, runRecord.id);
    assert.ok(staged);
    assert.equal(staged.serverId, created.id);
    assert.equal(staged.serverName, 'Linear Workspace');
    assert.equal(staged.code, 'MCP_AUTH_REQUIRED');

    const settledRun: Run = {
      ...runRecord,
      status: 'succeeded',
      endedAt: Date.now(),
      result: { noUpdate: true, mcpAuthRequired: staged },
    };
    store.put(STORE_TABLES.runs, settledRun);

    // 2. Notification policy bypasses quiet noUpdate suppression when mcpAuthRequired is present.
    assert.deepEqual(evaluateRunNotification(settledRun, 'on_error_only'), { deliver: true, kind: 'failure' });

    // 3. Unified Inbox surfaces mcp_auth_required in `decide` (Your call) with zero batch checkboxes.
    const inbox = createUnifiedInbox({ store });
    const snap = inbox.collectSnapshot();
    const authItem = snap.items.find((i) => i.kind === 'mcp_auth_required');
    assert.ok(authItem, 'expected mcp_auth_required item in Unified Inbox');
    assert.equal(authItem.group, 'decide');
    assert.deepEqual(authItem.batchActions, []);
    assert.equal(authItem.payload.serverId, created.id);
    assert.equal(authItem.payload.serverName, 'Linear Workspace');
    assert.equal(authItem.entity.kind, 'bot');
    assert.equal(authItem.entity.id, 'bot-1');

    // Non-owner ACL filters out host mcp_auth_required items.
    const aclStore = createRemoteAclStore(store);
    const aclEnforcer = createRemoteAclEnforcer({ store, aclStore });
    const memberPolicy = {
      ...aclStore.resolvePolicy('member-1'),
      bots: { defaultMode: 'chat_shared' as const, grants: {}, canCreateDedicatedBot: false },
    };
    const filteredForMember = aclEnforcer.filterRpcResult(memberPolicy, 'inbox.snapshot', {}, snap) as {
      items: Array<{ kind: string }>;
    };
    assert.equal(
      filteredForMember.items.some((i) => i.kind === 'mcp_auth_required'),
      false,
      'non-owner must not receive host MCP OAuth re-auth prompts',
    );

    // 4. Sealed Mobile Push delivers under `needs_me` level with localized Chinese copy.
    const sealSecret = new Uint8Array(32).fill(7);
    store.put(STORE_TABLES.settings, { id: 'desktop', language: 'zh-CN' });
    store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, {
      id: 'dev-owner',
      version: 1,
      name: 'Owner iPhone',
      platform: 'ios',
      publicKey: 'pk-owner',
      status: 'active',
      principalId: OWNER_PRINCIPAL_ID,
      authEpoch: 1,
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
    });
    const dispatched: Array<{ collapseId: string; sealedPayload: SealedPushEnvelope }> = [];
    const push = createRemotePushService({
      store,
      secrets,
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Mac Studio' }),
      getPushNotificationLevel: () => 'needs_me',
      isDesktopFocusedAndActive: () => false,
      deliverToGateway: async (payload) => {
        dispatched.push({ collapseId: payload.collapseId, sealedPayload: payload.sealedPayload });
        return { forwarded: true };
      },
    });
    await push.register('dev-owner', {
      platform: 'ios',
      pushToken: 'apns-token-1',
      pushSealSecret: encodeBase64Url(sealSecret),
    });
    const sentCount = await push.onRunSettled({
      runId: settledRun.id,
      sessionId: 'sess-1',
      entityName: 'Ops Bot',
      status: 'succeeded',
      noUpdate: true,
    });
    assert.equal(sentCount, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.collapseId, `th:host-1:mcp-auth:${created.id}`);
    const opened = openPushNotification(nodeCryptoProvider, sealSecret, dispatched[0]!.sealedPayload);
    assert.ok(opened.body.includes('Linear Workspace'));
    assert.ok(opened.deepLink.includes('/bots/bot-1/sessions/sess-1'));
    push.close();

    // 5. Once server transitions to oauthStatus === 'signed_in', Inbox alert auto-clears.
    const updatedSrv = store.get<Item>(STORE_TABLES.mcp_servers, created.id)!;
    store.put(STORE_TABLES.mcp_servers, {
      ...updatedSrv,
      oauthStatus: 'signed_in',
      status: 'ready',
      mcpAuthRequired: undefined,
    });
    const afterSignIn = inbox.collectSnapshot();
    assert.equal(
      afterSignIn.items.some((i) => i.kind === 'mcp_auth_required'),
      false,
      'mcp_auth_required inbox alert must clear automatically when oauthStatus === signed_in',
    );
    mcp.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
