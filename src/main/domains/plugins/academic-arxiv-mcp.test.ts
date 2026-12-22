import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Data } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { StdioConnection } from '../stdio';
import {
  ACADEMIC_ARXIV_MCP_VERSION,
  ACADEMIC_ARXIV_TOOL_NAMES,
  assertAllowedAcademicUrl,
  assertSafeAcademicFile,
  decodeXmlEntities,
  extractCitationKeysFromManuscript,
  formatBibtexEntry,
  normalizeArxivId,
  normalizeDoi,
  parseArxivAtomXml,
  parseBibtexEntries,
  safeAcademicFetch,
} from './academic-arxiv-script';
import { installToolPackMcp, listToolPacksCatalog } from './tool-packs';

const SAMPLE_ARXIV_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>42</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v2</id>
    <updated>2024-02-01T12:00:00Z</updated>
    <published>2024-01-22T09:30:00Z</published>
    <title>Scaling Sparse Attention &amp; Long Contexts</title>
    <summary>We study sparse attention across 1M tokens &lt;fast&gt;.</summary>
    <author><name>Alice Zhang</name></author>
    <author><name>Bob Li</name></author>
    <arxiv:doi>10.1145/1234567.8901234</arxiv:doi>
    <link title="pdf" href="http://arxiv.org/pdf/2401.12345v2" rel="related" type="application/pdf"/>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
</feed>`;

describe('academic-arxiv MCP v2.0.0 security, parsers, stdio bridge, and upgrade detection', () => {
  it('enforces strict HTTPS allowlist, IP/loopback/metadata blocking, redirect hop checks, and response cap', async () => {
    // Allowed public academic hosts pass.
    assert.equal(
      assertAllowedAcademicUrl('https://export.arxiv.org/api/query?search_query=all:llm').hostname,
      'export.arxiv.org',
    );
    assert.equal(assertAllowedAcademicUrl('https://api.crossref.org/works/10.1145/123').hostname, 'api.crossref.org');

    // Non-HTTPS, IP literals, loopback, cloud metadata, and disallowed hosts are rejected.
    assert.throws(() => assertAllowedAcademicUrl('http://export.arxiv.org/api/query'), /non-HTTPS/i);
    assert.throws(() => assertAllowedAcademicUrl('https://127.0.0.1/secret'), /IP literal/i);
    assert.throws(() => assertAllowedAcademicUrl('https://169.254.169.254/latest/meta-data/'), /IP literal/i);
    assert.throws(() => assertAllowedAcademicUrl('https://[::1]/admin'), /IP literal/i);
    assert.throws(() => assertAllowedAcademicUrl('https://localhost/api'), /local or internal/i);
    assert.throws(
      () => assertAllowedAcademicUrl('https://metadata.google.internal/computeMetadata'),
      /local or internal/i,
    );
    assert.throws(() => assertAllowedAcademicUrl('https://evil.example.com/exfil'), /disallowed host/i);

    // Redirect hop to a disallowed host MUST be blocked before fetching the target.
    const seenUrls: string[] = [];
    await assert.rejects(
      () =>
        safeAcademicFetch('https://doi.org/10.1000/test', {
          fetchImpl: (async (input: string | URL | Request) => {
            seenUrls.push(String(input));
            return new Response(null, {
              status: 302,
              headers: { location: 'https://169.254.169.254/latest/meta-data/' },
            });
          }) as typeof fetch,
        }),
      /IP literal/i,
    );
    assert.deepEqual(seenUrls, ['https://doi.org/10.1000/test']);

    // Redirect hop within ALLOWED_HOSTS succeeds (doi.org -> data.crosscite.org).
    let hopCount = 0;
    const okRedirect = await safeAcademicFetch('https://doi.org/10.1000/ok', {
      fetchImpl: (async (input: string | URL | Request) => {
        hopCount += 1;
        if (String(input).startsWith('https://doi.org/')) {
          return new Response(null, {
            status: 303,
            headers: { location: 'https://data.crosscite.org/application/x-bibtex/10.1000/ok' },
          });
        }
        return new Response('@article{ok2024, title={OK}}', { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(hopCount, 2);
    assert.equal(okRedirect.status, 200);
    assert.match(okRedirect.text, /@article\{ok2024/);

    // Exceeding 3 redirect hops is blocked.
    await assert.rejects(
      () =>
        safeAcademicFetch('https://doi.org/10.1000/loop', {
          fetchImpl: (async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'https://data.crosscite.org/next' },
            })) as typeof fetch,
        }),
      /maximum redirect hops/i,
    );

    // Oversized response body (> maxBytes) is rejected.
    await assert.rejects(
      () =>
        safeAcademicFetch('https://export.arxiv.org/api/query?id_list=2401.12345', {
          maxBytes: 64,
          fetchImpl: (async () => new Response('x'.repeat(200), { status: 200 })) as typeof fetch,
        }),
      /exceeded max allowed size/i,
    );
  });

  it('parses Atom XML, normalizes arXiv IDs & DOIs, parses BibTeX with duplicates, and verifies manuscript citations', () => {
    const parsedXml = parseArxivAtomXml(SAMPLE_ARXIV_ATOM_XML);
    assert.equal(parsedXml.totalResults, 42);
    assert.equal(parsedXml.papers.length, 1);
    const paper = parsedXml.papers[0]!;
    assert.equal(paper.arxivId, '2401.12345v2');
    assert.equal(paper.title, 'Scaling Sparse Attention & Long Contexts');
    assert.deepEqual(paper.authors, ['Alice Zhang', 'Bob Li']);
    assert.equal(paper.year, 2024);
    assert.equal(paper.pdfUrl, 'https://arxiv.org/pdf/2401.12345v2');
    assert.equal(paper.doi, '10.1145/1234567.8901234');
    assert.deepEqual(paper.categories, ['cs.CL', 'cs.LG']);

    assert.equal(normalizeArxivId('arXiv:2401.12345v2'), '2401.12345v2');
    assert.equal(normalizeArxivId('https://arxiv.org/pdf/2401.12345.pdf'), '2401.12345');
    assert.equal(normalizeDoi('https://doi.org/10.1145/3292500.3330701'), '10.1145/3292500.3330701');
    assert.throws(() => normalizeArxivId('not-an-id'), /Invalid arXiv/);
    assert.throws(() => normalizeDoi('not-a-doi'), /Invalid DOI/);

    const bibRaw = `
@article{vaswani2017,
  title = {{Attention Is All You Need}},
  author = {Vaswani, Ashish and Shazeer, Noam},
  year = {2017},
  doi = {10.5555/3295222.3295349},
}
@inproceedings{vaswani2017,
  title = "Duplicate Key Paper",
  author = "Someone",
  year = 2018,
  doi = {https://doi.org/10.5555/3295222.3295349}
}
@misc{unused2025,
  title = {Unused Entry},
  author = {Author},
  year = {2025}
}
`;
    const bib = parseBibtexEntries(bibRaw);
    assert.equal(bib.entries.length, 3);
    assert.deepEqual(bib.duplicateCiteKeys, ['vaswani2017']);
    assert.deepEqual(bib.duplicateDois, ['10.5555/3295222.3295349']);

    const tex = `
% \\cite{commentedOut2020}
As shown in \\cite[Section 2]{vaswani2017, missingRef2024} and \\citep{anotherMissing}.
Markdown style [@vaswani2017; @mdMissing2025].
`;
    const cited = extractCitationKeysFromManuscript(tex);
    assert.deepEqual(cited.sort(), ['anotherMissing', 'mdMissing2025', 'missingRef2024', 'vaswani2017']);

    const formatted = formatBibtexEntry({
      citeKey: 'vaswani2017',
      title: 'Attention Is All You Need',
      authors: 'Vaswani et al.',
      year: 2017,
      venue: 'NeurIPS',
      doi: '10.5555/3295222.3295349',
    });
    assert.match(formatted, /@article\{vaswani2017,/);
    assert.match(formatted, /journal = \{NeurIPS\}/);
    assert.match(formatted, /doi = \{10\.5555\/3295222\.3295349\}/);
  });

  it('runs real stdio v2.0.0 MCP bridge (5 read-only tools, parse_and_verify_bib, traversal guard) and detects v1 -> v2 updates', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-arxiv-v2-data-'));
    const workDir = mkdtempSync(join(tmpdir(), 'th-arxiv-v2-work-'));
    const store = openWorkspace(dataRoot);
    let testConnectionCalls = 0;

    try {
      const saveMcpServer = async (payload: Data) => {
        const existing = payload.id ? store.get(STORE_TABLES.mcp_servers, String(payload.id)) : undefined;
        const rec = {
          ...(existing ?? {}),
          id: (payload.id as string) || 'mcp_academic',
          version: ((existing as { version?: number } | undefined)?.version ?? 0) + 1,
          ...payload,
        };
        store.put(STORE_TABLES.mcp_servers, rec as never);
        return rec;
      };
      const testMcpConnection = async (payload: Data) => {
        testConnectionCalls += 1;
        return store.get(STORE_TABLES.mcp_servers, String(payload.id)) ?? payload;
      };

      // Simulate an already-installed v1.0.0 academic-arxiv runtime receipt on disk.
      const legacyDir = join(dataRoot, 'plugins', 'runtimes', 'tidehand.mcp.academic-arxiv');
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, 'server.mjs'), '// legacy v1\n', 'utf8');
      writeFileSync(
        join(legacyDir, 'receipt.json'),
        JSON.stringify({
          schemaVersion: 1,
          packId: 'tidehand.mcp.academic-arxiv',
          version: '1.0.0',
          packageSha256: 'oldsha',
        }),
        'utf8',
      );
      await saveMcpServer({
        id: 'mcp_academic',
        name: 'Academic Citation & BibTeX Bridge',
        catalogId: 'tidehand.mcp.academic-arxiv',
        transport: 'stdio',
        enabled: true,
      });

      const beforeCatalog = listToolPacksCatalog(store, undefined, dataRoot);
      const beforeItem = beforeCatalog.find((item) => item.id === 'tidehand.mcp.academic-arxiv');
      assert.equal(beforeItem?.installed, true);
      assert.equal(beforeItem?.installedVersion, '1.0.0');
      assert.equal(beforeItem?.version, ACADEMIC_ARXIV_MCP_VERSION);
      assert.equal(beforeItem?.updateAvailable, true);

      // Reinstalling cleanly upgrades server.mjs + receipt.json and calls testMcpConnection.
      const upgraded = await installToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.academic-arxiv',
        env: { ACADEMIC_WORKSPACE_ROOT: workDir },
        saveMcpServer,
        testMcpConnection,
      });
      assert.equal(existsSync(upgraded.scriptPath), true);
      assert.equal(testConnectionCalls, 1);
      const receiptAfter = JSON.parse(readFileSync(join(legacyDir, 'receipt.json'), 'utf8')) as {
        version: string;
        packageSha256: string;
      };
      assert.equal(receiptAfter.version, ACADEMIC_ARXIV_MCP_VERSION);
      assert.equal(receiptAfter.packageSha256, upgraded.packageSha256);

      const afterItem = listToolPacksCatalog(store, undefined, dataRoot).find(
        (item) => item.id === 'tidehand.mcp.academic-arxiv',
      );
      assert.equal(afterItem?.installed, true);
      assert.equal(afterItem?.installedVersion, ACADEMIC_ARXIV_MCP_VERSION);
      assert.equal(afterItem?.updateAvailable, undefined);

      // Spawn the real materialized v2.0.0 stdio MCP server and test tools/list + tools/call.
      writeFileSync(
        join(workDir, 'refs.bib'),
        `@article{smith2024,\n  title = {Real Bridges},\n  author = {Jane Smith},\n  year = {2024},\n  doi = {10.1000/bridge}\n}\n`,
        'utf8',
      );
      writeFileSync(
        join(workDir, 'paper.tex'),
        `\\section{Intro}\nWe build on \\cite{smith2024, ghost2025}.\n`,
        'utf8',
      );

      const conn = new StdioConnection(process.execPath, [upgraded.scriptPath], legacyDir, {
        ...process.env,
        ACADEMIC_WORKSPACE_ROOT: workDir,
      });
      try {
        await conn.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '2.0.0' },
        });
        const listed = (await conn.request('tools/list', {})) as {
          tools: Array<{
            name: string;
            annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
          }>;
        };
        assert.deepEqual(
          listed.tools.map((t) => t.name),
          [...ACADEMIC_ARXIV_TOOL_NAMES],
        );
        for (const tool of listed.tools) {
          assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be readOnlyHint=true`);
          assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must be destructiveHint=false`);
          assert.equal(tool.annotations?.idempotentHint, true, `${tool.name} must be idempotentHint=true`);
        }

        // Backward-compatible format_bibtex_entry.
        const bibCall = (await conn.request('tools/call', {
          name: 'format_bibtex_entry',
          arguments: { citeKey: 'smith2024', title: 'Real Bridges', authors: 'Jane Smith', year: 2024 },
        })) as { content: Array<{ text: string }> };
        assert.match(bibCall.content[0]!.text, /@article\{smith2024,/);

        // parse_and_verify_bib verifies citations cleanly.
        const verifyCall = (await conn.request('tools/call', {
          name: 'parse_and_verify_bib',
          arguments: { bibPath: 'refs.bib', manuscriptPath: 'paper.tex' },
        })) as { content: Array<{ text: string }> };
        const verified = JSON.parse(verifyCall.content[0]!.text) as {
          entryCount: number;
          missingCiteKeys: string[];
          citedKeys: string[];
        };
        assert.equal(verified.entryCount, 1);
        assert.deepEqual(verified.missingCiteKeys, ['ghost2025']);
        assert.deepEqual(verified.citedKeys.sort(), ['ghost2025', 'smith2024']);

        // Path traversal outside ACADEMIC_WORKSPACE_ROOT is rejected cleanly as isError.
        const escapeCall = (await conn.request('tools/call', {
          name: 'parse_and_verify_bib',
          arguments: { bibPath: '../outside.bib' },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(escapeCall.isError, true);
        assert.match(escapeCall.content[0]!.text, /traversal|escapes/i);

        // Symlink extension bypass inside workspace (notes.txt -> secret.json) is blocked by real stdio runtime!
        writeFileSync(join(workDir, 'secret.json'), '{"token":"topsecret"}', 'utf8');
        symlinkSync(join(workDir, 'secret.json'), join(workDir, 'sneaky.txt'));
        const symlinkExtCall = (await conn.request('tools/call', {
          name: 'parse_and_verify_bib',
          arguments: { bibPath: 'refs.bib', manuscriptPath: 'sneaky.txt' },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(symlinkExtCall.isError, true);
        assert.match(symlinkExtCall.content[0]!.text, /extension.*not permitted/i);

        // Adversarial nested-bracket manuscript runs in linear time inside real stdio runtime!
        writeFileSync(join(workDir, 'adversarial.md'), '['.repeat(15_000) + '@smith2024', 'utf8');
        const t0 = performance.now();
        const advCall = (await conn.request('tools/call', {
          name: 'parse_and_verify_bib',
          arguments: { bibPath: 'refs.bib', manuscriptPath: 'adversarial.md' },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(advCall.isError, undefined);
        assert.ok(performance.now() - t0 < 1500, 'Embedded citation scanner must complete quickly without ReDoS');
      } finally {
        conn.stop();
      }

      // Unconfigured ACADEMIC_WORKSPACE_ROOT fails closed in real stdio runtime!
      const noRootEnv = { ...process.env };
      delete noRootEnv.ACADEMIC_WORKSPACE_ROOT;
      const noRootConn = new StdioConnection(process.execPath, [upgraded.scriptPath], legacyDir, noRootEnv);
      try {
        await noRootConn.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '2.0.0' },
        });
        const failClosedCall = (await noRootConn.request('tools/call', {
          name: 'parse_and_verify_bib',
          arguments: { bibPath: join(workDir, 'refs.bib') },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(failClosedCall.isError, true);
        assert.match(failClosedCall.content[0]!.text, /ACADEMIC_WORKSPACE_ROOT/i);
      } finally {
        noRootConn.stop();
      }

      // Missing/unreadable receipt.json on an installed pack flags updateAvailable: true (P1-12).
      rmSync(join(legacyDir, 'receipt.json'), { force: true });
      const missingReceiptItem = listToolPacksCatalog(store, undefined, dataRoot).find(
        (item) => item.id === 'tidehand.mcp.academic-arxiv',
      );
      assert.equal(missingReceiptItem?.installed, true);
      assert.equal(missingReceiptItem?.updateAvailable, true);
    } finally {
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('enforces fail-closed workspace root, prevents file-existence oracle & symlink ext bypass, blocks non-443 ports, cancels redirect bodies, and resists ReDoS/RangeError', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'th-arxiv-sec-work-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'th-arxiv-sec-out-'));
    try {
      writeFileSync(join(workDir, 'ok.bib'), '@article{k, title={T}}', 'utf8');
      writeFileSync(join(workDir, 'secret.json'), '{"secret":true}', 'utf8');
      symlinkSync(join(workDir, 'secret.json'), join(workDir, 'notes.txt'));
      writeFileSync(join(outsideDir, 'real.bib'), '@article{o, title={O}}', 'utf8');
      symlinkSync(join(outsideDir, 'real.bib'), join(workDir, 'escape.bib'));

      // P0-1: Unset, empty, '/', and $HOME fail closed.
      assert.throws(() => assertSafeAcademicFile('ok.bib', ['.bib'], ''), /ACADEMIC_WORKSPACE_ROOT/i);
      assert.throws(() => assertSafeAcademicFile('ok.bib', ['.bib'], undefined), /ACADEMIC_WORKSPACE_ROOT/i);
      assert.throws(() => assertSafeAcademicFile('ok.bib', ['.bib'], '/'), /root or home/i);
      assert.throws(() => assertSafeAcademicFile('ok.bib', ['.bib'], homedir()), /root or home/i);

      // P0-1: Containment checked BEFORE existsSync -> identical error for existing vs nonexistent outside paths (no oracle).
      let errExisting = '';
      let errMissing = '';
      try {
        assertSafeAcademicFile(join(outsideDir, 'real.bib'), ['.bib'], workDir);
      } catch (e) {
        errExisting = e instanceof Error ? e.message : String(e);
      }
      try {
        assertSafeAcademicFile(join(outsideDir, 'does-not-exist.bib'), ['.bib'], workDir);
      } catch (e) {
        errMissing = e instanceof Error ? e.message : String(e);
      }
      assert.match(errExisting, /escapes configured ACADEMIC_WORKSPACE_ROOT/i);
      assert.equal(errExisting, errMissing);

      // P0-1: Symlink extension bypass (notes.txt -> secret.json) and out-of-root symlink both fail.
      assert.throws(() => assertSafeAcademicFile('notes.txt', ['.txt', '.md'], workDir), /extension.*not permitted/i);
      assert.throws(() => assertSafeAcademicFile('escape.bib', ['.bib'], workDir), /escapes/i);
      assert.ok(assertSafeAcademicFile('ok.bib', ['.bib'], workDir).endsWith('ok.bib'));

      // P1-7: Non-standard port blocked, default 443 allowed.
      assert.throws(() => assertAllowedAcademicUrl('https://export.arxiv.org:8443/api/query'), /non-standard port/i);
      assert.equal(assertAllowedAcademicUrl('https://export.arxiv.org:443/api/query').hostname, 'export.arxiv.org');

      // P1-7: Redirect response body is cancelled before continuing.
      let cancelCount = 0;
      const redirRes = await safeAcademicFetch('https://doi.org/10.1000/test', {
        fetchImpl: (async (input: string | URL | Request) => {
          if (String(input).startsWith('https://doi.org/')) {
            return {
              status: 302,
              headers: new Headers({ location: 'https://data.crosscite.org/ok' }),
              body: {
                cancel: async () => {
                  cancelCount += 1;
                },
              },
            } as unknown as Response;
          }
          return new Response('ok', { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(redirRes.status, 200);
      assert.equal(cancelCount, 1);

      // P1-5: decodeXmlEntities never throws RangeError on invalid/surrogate code points.
      assert.equal(
        decodeXmlEntities('&#65;&#x42;&#x99999999;&#99999999;&#55296;&#xD800;'),
        'AB&#x99999999;&#99999999;&#55296;&#xD800;',
      );

      // P1-5: Linear-time ReDoS resistance in parseArxivAtomXml and extractCitationKeysFromManuscript.
      const tXml = performance.now();
      parseArxivAtomXml(
        `<entry><id>http://arxiv.org/abs/2401.00001</id><title>T</title>${'<author>'.repeat(20_000)}</entry>`,
      );
      assert.ok(performance.now() - tXml < 200, 'parseArxivAtomXml must not exhibit ReDoS');

      const tCite = performance.now();
      extractCitationKeysFromManuscript('['.repeat(20_000) + '@key1');
      assert.ok(performance.now() - tCite < 200, 'extractCitationKeysFromManuscript must not exhibit ReDoS');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
