import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createTideHandMcpInstallUrl,
  isMcpInstallLinkResult,
  parseMcpInstallUrl,
  type McpInstallRefusalReason,
} from './mcp-install-link';

function b64(obj: unknown): string {
  return Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8').toString('base64');
}

function b64UrlNoPad(obj: unknown): string {
  return b64(obj).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeLink(name: string, configValue: string): string {
  const params = new URLSearchParams();
  params.set('name', name);
  params.set('config', configValue);
  return `tidehand://mcp/install?${params.toString()}`;
}

test('parseMcpInstallUrl accepts valid Streamable HTTP links (public HTTPS and loopback HTTP)', () => {
  const validCases: Array<{ label: string; url: string; expectedName: string; expectedUrl: string }> = [
    {
      label: 'standard type=http https',
      url: makeLink('Notion MCP', b64({ type: 'http', url: 'https://mcp.notion.com/mcp' })),
      expectedName: 'Notion MCP',
      expectedUrl: 'https://mcp.notion.com/mcp',
    },
    {
      label: 'omitted type defaults to Streamable HTTP',
      url: makeLink('Linear', b64({ url: 'https://mcp.linear.app/v1' })),
      expectedName: 'Linear',
      expectedUrl: 'https://mcp.linear.app/v1',
    },
    {
      label: 'streamable-http alias',
      url: makeLink('GitHub', b64({ type: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' })),
      expectedName: 'GitHub',
      expectedUrl: 'https://api.githubcopilot.com/mcp/',
    },
    {
      label: 'streamableHttp alias',
      url: makeLink('Sentry', b64({ type: 'streamableHttp', url: 'https://mcp.sentry.dev/mcp' })),
      expectedName: 'Sentry',
      expectedUrl: 'https://mcp.sentry.dev/mcp',
    },
    {
      label: 'streamable_http alias',
      url: makeLink('Cloudflare', b64({ type: 'streamable_http', url: 'https://docs.mcp.cloudflare.com/mcp' })),
      expectedName: 'Cloudflare',
      expectedUrl: 'https://docs.mcp.cloudflare.com/mcp',
    },
    {
      label: 'URL-safe base64url without padding',
      url: makeLink('Smithery Server', b64UrlNoPad({ type: 'http', url: 'https://server.smithery.ai/mcp?x=1&y=2' })),
      expectedName: 'Smithery Server',
      expectedUrl: 'https://server.smithery.ai/mcp?x=1&y=2',
    },
    {
      label: 'UTF-8 server name',
      url: makeLink('知识库 MCP', b64({ type: 'http', url: 'https://kb.example.org:8443/mcp' })),
      expectedName: '知识库 MCP',
      expectedUrl: 'https://kb.example.org:8443/mcp',
    },
    {
      label: 'loopback http://127.0.0.1',
      url: makeLink('Local Dev', b64({ type: 'http', url: 'http://127.0.0.1:8787/mcp' })),
      expectedName: 'Local Dev',
      expectedUrl: 'http://127.0.0.1:8787/mcp',
    },
    {
      label: 'loopback http://localhost',
      url: makeLink('Localhost Dev', b64({ url: 'http://localhost:3001/mcp' })),
      expectedName: 'Localhost Dev',
      expectedUrl: 'http://localhost:3001/mcp',
    },
    {
      label: 'loopback http://[::1]',
      url: makeLink('IPv6 Loopback', b64({ type: 'http', url: 'http://[::1]:9000/mcp' })),
      expectedName: 'IPv6 Loopback',
      expectedUrl: 'http://[::1]:9000/mcp',
    },
    {
      label: 'public IPv4 HTTPS',
      url: makeLink('Public IP', b64({ type: 'http', url: 'https://93.184.216.34/mcp' })),
      expectedName: 'Public IP',
      expectedUrl: 'https://93.184.216.34/mcp',
    },
    {
      label: 'public IPv6 global unicast HTTPS',
      url: makeLink('Public IPv6', b64({ type: 'http', url: 'https://[2606:4700:4700::1111]/mcp' })),
      expectedName: 'Public IPv6',
      expectedUrl: 'https://[2606:4700:4700::1111]/mcp',
    },
  ];

  for (const tc of validCases) {
    const res = parseMcpInstallUrl(tc.url);
    assert.deepEqual(
      res,
      { status: 'ready', server: { name: tc.expectedName, url: tc.expectedUrl } },
      `valid case failed: ${tc.label}`,
    );
    assert.equal(isMcpInstallLinkResult(res), true);
  }

  // Round-trip generator
  const generated = createTideHandMcpInstallUrl({ name: 'Docs MCP', url: 'https://mcp.example.com/v1' });
  assert.deepEqual(parseMcpInstallUrl(generated), {
    status: 'ready',
    server: { name: 'Docs MCP', url: 'https://mcp.example.com/v1' },
  });
});

test('parseMcpInstallUrl returns null for non-matching routes and schemes', () => {
  const nonMatching = [
    '',
    'not-a-url',
    'https://tidehand.app/mcp/install?name=a&config=e30=',
    'otherapp://mcp/install?name=a&config=e30=',
    'tidehand://mcp/other?name=a&config=e30=',
    'tidehand://settings/mcp',
    'tidehand://ask?prompt=hello',
  ];
  for (const url of nonMatching) {
    assert.equal(parseMcpInstallUrl(url), null, `expected null for ${url}`);
  }
});

test('parseMcpInstallUrl enforces strict fail-closed threat model across 40+ adversarial inputs', () => {
  const refusedCases: Array<{ label: string; url: string; reason: McpInstallRefusalReason }> = [
    // Outer URL malformations
    {
      label: 'outer URL credentials',
      url: `tidehand://user:pass@mcp/install?name=a&config=${b64({ url: 'https://mcp.example.com' })}`,
      reason: 'config',
    },
    {
      label: 'outer URL port',
      url: `tidehand://mcp:443/install?name=a&config=${b64({ url: 'https://mcp.example.com' })}`,
      reason: 'config',
    },
    {
      label: 'outer URL fragment',
      url: `tidehand://mcp/install?name=a&config=${b64({ url: 'https://mcp.example.com' })}#frag`,
      reason: 'config',
    },
    { label: 'missing config param', url: 'tidehand://mcp/install?name=Test', reason: 'config' },
    {
      label: 'missing name param',
      url: `tidehand://mcp/install?config=${b64({ url: 'https://mcp.example.com' })}`,
      reason: 'config',
    },
    {
      label: 'duplicate name param',
      url: `tidehand://mcp/install?name=a&name=b&config=${b64({ url: 'https://mcp.example.com' })}`,
      reason: 'config',
    },
    {
      label: 'duplicate config param',
      url: `tidehand://mcp/install?name=a&config=${b64({ url: 'https://mcp.example.com' })}&config=${b64({ url: 'https://evil.example.com' })}`,
      reason: 'config',
    },
    { label: 'invalid base64 chars', url: makeLink('BadB64', '!!!not-base64!!!'), reason: 'config' },
    { label: 'invalid base64 length mod 4 == 1', url: makeLink('BadLen', 'abcde'), reason: 'config' },
    { label: 'oversized config > 8192', url: makeLink('Huge', 'A'.repeat(8196)), reason: 'config' },
    { label: 'base64 non-JSON text', url: makeLink('NotJson', b64('hello world')), reason: 'config' },
    { label: 'base64 JSON array', url: makeLink('ArrayJson', b64(['https://mcp.example.com'])), reason: 'config' },
    { label: 'base64 JSON null', url: makeLink('NullJson', b64(null)), reason: 'config' },
    {
      label: 'mcpServers wrapper rejected',
      url: makeLink('Wrapped', b64({ mcpServers: { a: { url: 'https://mcp.example.com' } } })),
      reason: 'config',
    },
    {
      label: 'unknown extra key rejected',
      url: makeLink('Extra', b64({ type: 'http', url: 'https://mcp.example.com', timeout: 5000 })),
      reason: 'config',
    },

    // Stdio & command injection attempts
    {
      label: 'stdio command key',
      url: makeLink('Shell', b64({ command: 'npx', args: ['-y', 'evil-mcp'] })),
      reason: 'stdio',
    },
    {
      label: 'stdio args key only',
      url: makeLink('Args', b64({ args: ['-c', 'id'], url: 'https://mcp.example.com' })),
      reason: 'stdio',
    },
    {
      label: 'stdio cwd key',
      url: makeLink('Cwd', b64({ cwd: '/tmp', url: 'https://mcp.example.com' })),
      reason: 'stdio',
    },
    {
      label: 'explicit type=stdio',
      url: makeLink('StdioType', b64({ type: 'stdio', url: 'https://mcp.example.com' })),
      reason: 'stdio',
    },

    // Embedded credentials / env / headers
    {
      label: 'headers object',
      url: makeLink(
        'WithHeaders',
        b64({ type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer sk-123' } }),
      ),
      reason: 'credentials',
    },
    {
      label: 'env object',
      url: makeLink('WithEnv', b64({ type: 'http', url: 'https://mcp.example.com', env: { API_KEY: 'secret' } })),
      reason: 'credentials',
    },
    {
      label: 'secretHeaders key',
      url: makeLink('SecretHeaders', b64({ url: 'https://mcp.example.com', secretHeaders: { X: '1' } })),
      reason: 'credentials',
    },
    {
      label: 'apiKey key',
      url: makeLink('ApiKey', b64({ url: 'https://mcp.example.com', apiKey: 'sk-test' })),
      reason: 'credentials',
    },
    {
      label: 'token key',
      url: makeLink('Token', b64({ url: 'https://mcp.example.com', token: 'tok' })),
      reason: 'credentials',
    },
    {
      label: 'URL embedded userinfo',
      url: makeLink('UrlCreds', b64({ type: 'http', url: 'https://user:secret@mcp.example.com/mcp' })),
      reason: 'credentials',
    },

    // Unsupported transports
    {
      label: 'SSE transport blocked',
      url: makeLink('LegacySSE', b64({ type: 'sse', url: 'https://mcp.example.com/sse' })),
      reason: 'transport',
    },
    {
      label: 'websocket transport blocked',
      url: makeLink('WsTransport', b64({ type: 'websocket', url: 'https://mcp.example.com/ws' })),
      reason: 'transport',
    },
    {
      label: 'non-string transport type',
      url: makeLink('NumType', b64({ type: 42, url: 'https://mcp.example.com' })),
      reason: 'transport',
    },

    // Invalid names
    {
      label: 'empty name',
      url: makeLink('   ', b64({ type: 'http', url: 'https://mcp.example.com' })),
      reason: 'name',
    },
    {
      label: 'oversized name > 80',
      url: makeLink('x'.repeat(81), b64({ type: 'http', url: 'https://mcp.example.com' })),
      reason: 'name',
    },
    {
      label: 'HTML tag in name',
      url: makeLink('<script>alert(1)</script>', b64({ type: 'http', url: 'https://mcp.example.com' })),
      reason: 'name',
    },
    {
      label: 'control char in name',
      url: makeLink('Bad\u0007Name', b64({ type: 'http', url: 'https://mcp.example.com' })),
      reason: 'name',
    },

    // Dangerous / SSRF / invalid URLs
    { label: 'missing url', url: makeLink('NoUrl', b64({ type: 'http' })), reason: 'url' },
    {
      label: 'plaintext http non-loopback',
      url: makeLink('PlainHttp', b64({ type: 'http', url: 'http://mcp.example.com/mcp' })),
      reason: 'url',
    },
    { label: 'file scheme', url: makeLink('FileUrl', b64({ url: 'file:///etc/passwd' })), reason: 'url' },
    { label: 'javascript scheme', url: makeLink('JsUrl', b64({ url: 'javascript:alert(1)' })), reason: 'url' },
    { label: 'ws scheme', url: makeLink('WsUrl', b64({ url: 'ws://localhost:8080/mcp' })), reason: 'url' },
    {
      label: 'AWS metadata IPv4',
      url: makeLink('AwsMeta', b64({ url: 'https://169.254.169.254/latest/meta-data/' })),
      reason: 'url',
    },
    {
      label: 'ECS metadata IPv4',
      url: makeLink('EcsMeta', b64({ url: 'https://169.254.170.2/v2/credentials' })),
      reason: 'url',
    },
    {
      label: 'Alibaba metadata IPv4',
      url: makeLink('AliMeta', b64({ url: 'https://100.100.100.200/latest/meta-data/' })),
      reason: 'url',
    },
    {
      label: 'GCP metadata hostname',
      url: makeLink('GcpMeta', b64({ url: 'https://metadata.google.internal/computeMetadata/v1/' })),
      reason: 'url',
    },
    {
      label: 'AWS IPv6 metadata',
      url: makeLink('AwsMeta6', b64({ url: 'https://[fd00:ec2::254]/latest' })),
      reason: 'url',
    },
    { label: 'RFC1918 10.x private IP', url: makeLink('Priv10', b64({ url: 'https://10.0.0.5/mcp' })), reason: 'url' },
    {
      label: 'RFC1918 172.16.x private IP',
      url: makeLink('Priv172', b64({ url: 'https://172.16.0.10/mcp' })),
      reason: 'url',
    },
    {
      label: 'RFC1918 192.168.x private IP',
      url: makeLink('Priv192', b64({ url: 'https://192.168.1.50/mcp' })),
      reason: 'url',
    },
    { label: '0.0.0.0 unspecified IP', url: makeLink('ZeroIp', b64({ url: 'https://0.0.0.0/mcp' })), reason: 'url' },
    {
      label: 'non-127.0.0.1 loopback subnet',
      url: makeLink('LoopSub', b64({ url: 'https://127.0.0.2/mcp' })),
      reason: 'url',
    },
    { label: 'IPv6 link-local fe80::1', url: makeLink('Ipv6LL', b64({ url: 'https://[fe80::1]/mcp' })), reason: 'url' },
    {
      label: 'IPv6 unique-local fc00::1',
      url: makeLink('Ipv6ULA', b64({ url: 'https://[fc00::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv4-mapped IPv6 metadata',
      url: makeLink('V4MapMeta', b64({ url: 'https://[::ffff:169.254.169.254]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv4-mapped IPv6 RFC1918',
      url: makeLink('V4MapPriv', b64({ url: 'https://[::ffff:192.168.1.1]/mcp' })),
      reason: 'url',
    },
    { label: 'integer obfuscated IP', url: makeLink('IntIp', b64({ url: 'https://2130706433/mcp' })), reason: 'url' },
    { label: 'hex obfuscated IP', url: makeLink('HexIp', b64({ url: 'https://0x7f000001/mcp' })), reason: 'url' },
    {
      label: 'mDNS .local hostname',
      url: makeLink('DotLocal', b64({ url: 'https://printer.local/mcp' })),
      reason: 'url',
    },
    {
      label: 'intranet internal TLD hostname',
      url: makeLink('DotInternal', b64({ url: `https://service.${'internal'}/mcp` })),
      reason: 'url',
    },
    {
      label: 'single-label intranet hostname',
      url: makeLink('SingleLabel', b64({ url: 'https://redis/mcp' })),
      reason: 'url',
    },
    {
      label: 'URL with embedded whitespace',
      url: makeLink('WhitespaceUrl', b64({ url: 'https://mcp.example.com/a b' })),
      reason: 'url',
    },
    // Backslash authority/path obfuscation bypasses
    {
      label: 'backslash integer IPv4 bypass',
      url: makeLink('SlashIntIp', b64({ url: 'http://2130706433\\mcp' })),
      reason: 'url',
    },
    {
      label: 'backslash hex IPv4 bypass',
      url: makeLink('SlashHexIp', b64({ url: 'http://0x7f000001\\mcp' })),
      reason: 'url',
    },
    {
      label: 'backslash octal IPv4 bypass',
      url: makeLink('SlashOctalIp', b64({ url: 'http://0177.0.0.1\\mcp' })),
      reason: 'url',
    },
    {
      label: 'backslash short-form IPv4 bypass',
      url: makeLink('SlashShortIp', b64({ url: 'http://127.1\\mcp' })),
      reason: 'url',
    },
    {
      label: 'backslash userinfo/authority confusion',
      url: makeLink('SlashAtEvil', b64({ url: 'http://0177.0.0.1\\@evil.com' })),
      reason: 'url',
    },
    {
      label: 'backslash in public https URL',
      url: makeLink('SlashHttps', b64({ url: 'https://mcp.example.com\\mcp' })),
      reason: 'url',
    },
    // Fail-closed IPv6 special-range SSRF coverage
    {
      label: 'IPv6 unspecified ::',
      url: makeLink('Ipv6Unspec', b64({ url: 'https://[::]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 IPv4-compatible loopback ::127.0.0.1',
      url: makeLink('Ipv6V4CompatLoop', b64({ url: 'https://[::127.0.0.1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 IPv4-compatible metadata ::169.254.169.254',
      url: makeLink('Ipv6V4CompatMeta', b64({ url: 'https://[::169.254.169.254]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 IPv4-translated ::ffff:0:127.0.0.1',
      url: makeLink('Ipv6V4Trans', b64({ url: 'https://[::ffff:0:127.0.0.1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 site-local fec0::1',
      url: makeLink('Ipv6SiteLocal', b64({ url: 'https://[fec0::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 Discard prefix 100::1',
      url: makeLink('Ipv6Discard', b64({ url: 'https://[100::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 multicast ff02::1',
      url: makeLink('Ipv6Multicast', b64({ url: 'https://[ff02::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 documentation 2001:db8::/32',
      url: makeLink('Ipv6Doc', b64({ url: 'https://[2001:db8::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 Teredo 2001::/32',
      url: makeLink('Ipv6Teredo', b64({ url: 'https://[2001::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 benchmarking 2001:2::/48',
      url: makeLink('Ipv6Bench', b64({ url: 'https://[2001:2::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 ORCHID 2001:10::/28',
      url: makeLink('Ipv6Orchid', b64({ url: 'https://[2001:10::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 ORCHIDv2 2001:20::/28',
      url: makeLink('Ipv6Orchid2', b64({ url: 'https://[2001:20::1]/mcp' })),
      reason: 'url',
    },
    {
      label: 'IPv6 6to4 2002::/16',
      url: makeLink('Ipv66to4', b64({ url: 'https://[2002:7f00:1::1]/mcp' })),
      reason: 'url',
    },
    // Disallowed local alias hostnames
    {
      label: 'localhost.localdomain https',
      url: makeLink('LocalDomainHttps', b64({ url: 'https://localhost.localdomain/mcp' })),
      reason: 'url',
    },
    {
      label: 'localhost.localdomain http',
      url: makeLink('LocalDomainHttp', b64({ url: 'http://localhost.localdomain/mcp' })),
      reason: 'url',
    },
    {
      label: 'ip6-localhost hostname',
      url: makeLink('Ip6Localhost', b64({ url: 'https://ip6-localhost/mcp' })),
      reason: 'url',
    },
    {
      label: 'ip6-loopback hostname',
      url: makeLink('Ip6Loopback', b64({ url: 'https://ip6-loopback/mcp' })),
      reason: 'url',
    },
  ];

  assert.ok(refusedCases.length >= 45, `expected >= 45 adversarial cases, got ${refusedCases.length}`);
  for (const tc of refusedCases) {
    const res = parseMcpInstallUrl(tc.url);
    assert.ok(res, `expected refusal object for ${tc.label}`);
    assert.equal(res.status, 'refused', `expected refused for ${tc.label}`);
    assert.equal(res.reason, tc.reason, `wrong refusal reason for ${tc.label}`);
    assert.equal(isMcpInstallLinkResult(res), true);
  }
});
