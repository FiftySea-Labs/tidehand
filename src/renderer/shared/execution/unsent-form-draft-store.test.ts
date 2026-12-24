import assert from 'node:assert/strict';
import test from 'node:test';
import { clearQueryCacheForHost, setQueryCacheHostScope } from '../../app/query-cache';
import {
  clearAllUnsentFormDrafts,
  createUnsentFormDraftStore,
  formatUnsentDraftForCopy,
  isSecretDraftValue,
  isSecretFormField,
  MAX_UNSENT_FORM_DRAFT_CARDS,
  unsentFormDraftStore,
} from './unsent-form-draft-store';

test('isSecretFormField strictly excludes password, secret, and Vault fields in English and Chinese', () => {
  assert.equal(isSecretFormField({ isSecret: true, label: 'Favorite color' }), true);
  assert.equal(isSecretFormField({ secret: true, label: 'Notes' }), true);
  assert.equal(isSecretFormField({ sensitive: true, label: 'Notes' }), true);
  assert.equal(isSecretFormField({ secretHandoff: true, label: 'Notes' }), true);
  assert.equal(isSecretFormField({ ephemeralPrivacy: true, label: 'Notes' }), true);
  assert.equal(isSecretFormField({ textFieldType: 'password', label: 'Input' }), true);
  assert.equal(isSecretFormField({ textFieldType: 'obscured', label: 'Input' }), true);
  assert.equal(isSecretFormField({ label: 'Database Password' }), true);
  assert.equal(isSecretFormField({ label: 'OpenAI API Key' }), true);
  assert.equal(isSecretFormField({ path: '/fields/vault_secret' }), true);
  assert.equal(isSecretFormField({ label: '请输入访问密钥' }), true);
  assert.equal(isSecretFormField({ label: '账户密码' }), true);

  // Regular non-secret fields are allowed.
  assert.equal(isSecretFormField({ fieldId: 'summary', path: '/fields/summary', label: 'Release notes' }), false);
  assert.equal(isSecretFormField({ fieldId: 'q1', label: 'Preferred deployment region' }), false);
});

test('createUnsentFormDraftStore keys by (sessionId, turnId, requestId), strips secrets, clears on dismiss/submit, and enforces 50-card LRU cap', () => {
  let clock = 1_000;
  const store = createUnsentFormDraftStore(MAX_UNSENT_FORM_DRAFT_CARDS, () => ++clock);

  // Mixed secret + non-secret fields: only non-secret field is retained.
  const saved = store.save({
    kind: 'a2ui',
    sessionId: 'sess-1',
    turnId: 'msg-1',
    requestId: 'a2ui-card-1',
    title: 'Deploy config',
    entries: [
      { fieldId: 'region', label: 'Region', value: 'us-west-2', path: '/fields/region' },
      { fieldId: 'api_key', label: 'API Key', value: 'sk-super-secret', path: '/fields/api_key' },
      { fieldId: 'pw', label: 'Pass', value: 'hunter2', textFieldType: 'password' },
      { fieldId: 'notes', label: 'Notes', value: 'Roll out to canary first', path: '/fields/notes' },
    ],
  });
  assert.ok(saved);
  assert.equal(saved.entries.length, 2);
  assert.deepEqual(
    saved.entries.map((e) => e.fieldId),
    ['region', 'notes'],
  );
  assert.equal(formatUnsentDraftForCopy(saved.entries), 'Region: us-west-2\nNotes: Roll out to canary first');

  // cardSecret=true refuses retention completely and clears any prior entry.
  assert.equal(
    store.save({
      kind: 'ask_user',
      sessionId: 'sess-1',
      turnId: 'run-2',
      requestId: 'att-secret',
      cardSecret: true,
      entries: [{ fieldId: 'q1', label: 'Answer', value: 'private answer' }],
    }),
    undefined,
  );
  assert.equal(store.get({ sessionId: 'sess-1', turnId: 'run-2', requestId: 'att-secret' }), undefined);

  // Explicit Dismiss/X or Submit clears draft.
  store.clear({ sessionId: 'sess-1', turnId: 'msg-1', requestId: 'a2ui-card-1' });
  assert.equal(store.get({ sessionId: 'sess-1', turnId: 'msg-1', requestId: 'a2ui-card-1' }), undefined);

  // LRU cap strictly bounded at 50 cards.
  for (let i = 1; i <= 55; i += 1) {
    store.save({
      kind: 'ask_user',
      sessionId: 'sess-lru',
      turnId: `run-${i}`,
      requestId: `req-${i}`,
      entries: [{ fieldId: 'q1', label: 'Question', value: `Draft ${i}` }],
    });
    // Promote req-1 to MRU right after inserting req-50 so req-1 survives eviction.
    if (i === 50) {
      store.save({
        kind: 'ask_user',
        sessionId: 'sess-lru',
        turnId: 'run-1',
        requestId: 'req-1',
        entries: [{ fieldId: 'q1', label: 'Question', value: 'Draft 1 touched' }],
      });
    }
  }
  assert.equal(store.size(), 50);
  // req-1 was touched and must survive; req-2..req-6 (5 oldest untouched) must be evicted.
  assert.equal(
    store.get({ sessionId: 'sess-lru', turnId: 'run-1', requestId: 'req-1' })?.entries[0]?.value,
    'Draft 1 touched',
  );
  assert.equal(store.get({ sessionId: 'sess-lru', turnId: 'run-2', requestId: 'req-2' }), undefined);
  assert.equal(store.get({ sessionId: 'sess-lru', turnId: 'run-6', requestId: 'req-6' }), undefined);
  assert.ok(store.get({ sessionId: 'sess-lru', turnId: 'run-7', requestId: 'req-7' }));
  assert.ok(store.get({ sessionId: 'sess-lru', turnId: 'run-55', requestId: 'req-55' }));
});

test('[P0-6] isSecretFormField detects camelCase, snake_case, ZH sensitive fields, and secret value prefixes', () => {
  // CamelCase / snake_case / compound English secret identifiers
  for (const fieldId of [
    'userPassword',
    'clientSecret',
    'githubToken',
    'openaiApiKey',
    'dbCredentials',
    'sshPrivateKey',
    'vaultPassphrase',
    'loginOtp',
    'mfaTotp',
    'cardPin',
    'cardCvv',
    'authHeader',
    'sessionCookie',
    'userSession',
    'user_pwd',
  ]) {
    assert.equal(isSecretFormField({ fieldId }), true, `Expected ${fieldId} to be detected as secret`);
  }

  // Chinese sensitive labels
  for (const label of [
    'SSH 私钥',
    '短信验证码',
    '应用秘钥',
    '访问密钥',
    '登录密码',
    '安全口令',
    '访问令牌',
    '服务凭证',
    '银行卡号',
    '支付密码',
  ]) {
    assert.equal(isSecretFormField({ label }), true, `Expected "${label}" to be detected as secret`);
  }

  // Value-prefix secret detection even when field label is generic
  for (const secretValue of [
    'sk-proj-1234567890abcdef',
    'ghp_1234567890abcdef',
    'gho_abcdef1234567890',
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
  ]) {
    assert.equal(isSecretDraftValue(secretValue), true);
    assert.equal(isSecretFormField({ fieldId: 'notes', label: 'Notes', value: secretValue }), true);
  }

  // Non-secret fields with similar substrings (e.g. opinion, author) must NOT falsely match
  assert.equal(isSecretFormField({ fieldId: 'authorName', label: 'Author opinion', value: 'Looks good' }), false);
});

test('[P0-6] unsentFormDraftStore scopes drafts by hostId and clears on host switch, cache clear, and App Lock helper', () => {
  setQueryCacheHostScope('local');
  clearAllUnsentFormDrafts();

  // Direct store hostId isolation
  const isolated = createUnsentFormDraftStore();
  isolated.save({
    kind: 'a2ui',
    hostId: 'host-a',
    sessionId: 'sess-shared-id',
    turnId: 'msg-1',
    requestId: 'card-1',
    entries: [{ fieldId: 'env', label: 'Env', value: 'host-a-staging' }],
  });
  isolated.save({
    kind: 'a2ui',
    hostId: 'host-b',
    sessionId: 'sess-shared-id',
    turnId: 'msg-1',
    requestId: 'card-1',
    entries: [{ fieldId: 'env', label: 'Env', value: 'host-b-prod' }],
  });
  assert.equal(
    isolated.get({ hostId: 'host-a', sessionId: 'sess-shared-id', turnId: 'msg-1', requestId: 'card-1' })?.entries[0]
      ?.value,
    'host-a-staging',
  );
  assert.equal(
    isolated.get({ hostId: 'host-b', sessionId: 'sess-shared-id', turnId: 'msg-1', requestId: 'card-1' })?.entries[0]
      ?.value,
    'host-b-prod',
  );
  assert.equal(isolated.listForSession('sess-shared-id', 'host-a').length, 1);
  isolated.clearForHost('host-a');
  assert.equal(isolated.listForSession('sess-shared-id', 'host-a').length, 0);
  assert.equal(isolated.listForSession('sess-shared-id', 'host-b').length, 1);

  // Singleton clears automatically on host scope switch
  unsentFormDraftStore.save({
    kind: 'ask_user',
    sessionId: 'sess-1',
    turnId: 'run-1',
    requestId: 'att-1',
    entries: [{ fieldId: 'q1', label: 'Region', value: 'us-east-1' }],
  });
  assert.equal(unsentFormDraftStore.size(), 1);
  setQueryCacheHostScope('remote-host-2');
  assert.equal(unsentFormDraftStore.size(), 0);

  // Singleton clears on clearQueryCacheForHost() and clearAllUnsentFormDrafts() (App Lock)
  unsentFormDraftStore.save({
    kind: 'a2ui',
    sessionId: 'sess-2',
    turnId: 'msg-2',
    requestId: 'card-2',
    entries: [{ fieldId: 'notes', label: 'Notes', value: 'Check canary' }],
  });
  assert.equal(unsentFormDraftStore.size(), 1);
  clearQueryCacheForHost('remote-host-2');
  assert.equal(unsentFormDraftStore.size(), 0);

  unsentFormDraftStore.save({
    kind: 'a2ui',
    sessionId: 'sess-3',
    turnId: 'msg-3',
    requestId: 'card-3',
    entries: [{ fieldId: 'notes', label: 'Notes', value: 'Before lock' }],
  });
  assert.equal(unsentFormDraftStore.size(), 1);
  clearAllUnsentFormDrafts();
  assert.equal(unsentFormDraftStore.size(), 0);
  setQueryCacheHostScope('local');
});
