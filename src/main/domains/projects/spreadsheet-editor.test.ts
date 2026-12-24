import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveRemoteActionContract } from '@tidehand/remote-protocol';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { HostError } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { ProjectRecord } from '../../../shared/projects';
import { openWorkspace } from '../../storage/sqlite';
import { BASE_REMOTE_GATEWAY_CAPABILITIES } from '../../remote/gateway-capabilities';
import { DESKTOP_REMOTE_CAPABILITIES } from '../../remote-client/capabilities';
import { PROJECT_RPC_ACL_RULES } from '../../remote/acl/rpc-policy-evaluators';
import { captureProjectBinaryFileSnapshot, captureProjectFileSnapshot, listProjectFileHistory } from './file-history';
import { resolveSafeProjectPath } from './files';
import { createProjectsDomain } from './index';
import {
  editProjectSpreadsheetCell,
  readProjectSpreadsheetCell,
  readProjectSpreadsheetSheet,
} from './spreadsheet-editor';

function buildRichTestWorkbook(): Uint8Array {
  const enc = (s: string) => strToU8(s);
  return zipSync({
    '[Content_Types].xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`),
    '_rels/.rels': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
    'xl/workbook.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Budget" sheetId="1" r:id="rId1"/>
    <sheet name="Summary" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`),
    'xl/_rels/workbook.xml.rels': enc(`<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`),
    'xl/styles.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FF1F2937"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`),
    'xl/worksheets/sheet1.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="1" max="1" width="24" customWidth="1"/>
    <col min="2" max="2" width="16" customWidth="1"/>
  </cols>
  <sheetData>
    <row r="1">
      <c r="A1" s="1" t="inlineStr"><is><t>项目</t></is></c>
      <c r="B1" s="1" t="inlineStr"><is><t>金额</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>第一季度营收</t></is></c>
      <c r="B2"><v>100</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>第二季度营收</t></is></c>
      <c r="B3"><v>250</v></c>
    </row>
    <row r="4">
      <c r="A4" t="inlineStr"><is><t>总计</t></is></c>
      <c r="B4"><f>SUM(B2:B3)</f><v>350</v></c>
    </row>
    <row r="5">
      <c r="A5" t="inlineStr"><is><t>税额</t></is></c>
      <c r="B5"><f>B4*0.1</f><v>35</v></c>
    </row>
  </sheetData>
</worksheet>`),
    'xl/worksheets/sheet2.xml': enc(`<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>年度预测</t></is></c>
      <c r="B1"><f>Budget!B4*2</f><v>700</v></c>
    </row>
  </sheetData>
</worksheet>`),
  });
}

function makeProjectRecord(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj_xlsx_test',
    version: 1,
    name: 'Xlsx Test Project',
    rootPath,
    extraReadPaths: [],
    immutableDirs: ['04-Research'],
    leadBotId: 'bot_lead',
    memberBotIds: [],
    groupChatIds: [],
    flowIds: [],
    scheduleIds: [],
    archived: false,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

describe('P0-2 Projects .xlsx In-Place Cell & Formula Editing (projects-v9)', () => {
  it('registers projects-v9 capabilities, action contracts, and ACL rules', () => {
    assert.equal(BASE_REMOTE_GATEWAY_CAPABILITIES.includes('projects-v9'), true);
    assert.equal(DESKTOP_REMOTE_CAPABILITIES.has('projects-v9'), true);

    for (const action of [
      'projects.spreadsheet.readSheet',
      'projects.spreadsheet.readCell',
      'projects.spreadsheet.editCell',
    ]) {
      assert.equal(resolveRemoteActionContract(action, new Set(['projects-v8'])), undefined);
      assert.ok(resolveRemoteActionContract(action, new Set(['projects-v9'])));
    }

    assert.deepEqual(PROJECT_RPC_ACL_RULES['projects.spreadsheet.readSheet'], { kind: 'project_read' });
    assert.deepEqual(PROJECT_RPC_ACL_RULES['projects.spreadsheet.readCell'], { kind: 'project_read' });
    assert.deepEqual(PROJECT_RPC_ACL_RULES['projects.spreadsheet.editCell'], { kind: 'project_collaborate' });
  });

  it('edits numbers, Chinese text, and formulas with intra-sheet & cross-sheet recalc and preserves styles & widths', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-edit-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(join(rootPath, '02-Models'), { recursive: true });
    try {
      const project = makeProjectRecord(rootPath);
      const relPath = '02-Models/budget.xlsx';
      const absPath = join(rootPath, relPath);
      writeFileSync(absPath, buildRichTestWorkbook());

      // Read sheet & formula cell
      const sheet0 = await readProjectSpreadsheetSheet(project, { relPath, isOwner: true, canWrite: true });
      assert.equal(sheet0.editable, true);
      assert.deepEqual(sheet0.sheetNames, ['Budget', 'Summary']);
      assert.equal(sheet0.rows[3]?.[1]?.v, '350');
      assert.equal(sheet0.rows[3]?.[1]?.f, true);

      const cellB4 = await readProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 3,
        col: 1,
        isOwner: true,
        canWrite: true,
      });
      assert.equal(cellB4.a1, 'B4');
      assert.equal(cellB4.input, '=SUM(B2:B3)');
      assert.equal(cellB4.displayText, '350');
      assert.equal(cellB4.isFormula, true);

      // Edit B2 from 100 -> 400; B4 (=650), B5 (=65), and Summary!B1 (=1300) recalculate!
      const editNum = await editProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 1,
        col: 1,
        input: '400',
        expectedSha256: sheet0.sha256,
        isOwner: true,
        canWrite: true,
        dataRoot,
      });
      assert.equal(editNum.applied, true);
      assert.equal(editNum.displayText, '400');
      assert.ok(editNum.snapshotId);
      const recalcMap = new Map(editNum.recalculated.map((r) => [`${r.sheetName}!${r.a1}`, r.displayText]));
      assert.equal(recalcMap.get('Budget!B4'), '650');
      assert.equal(recalcMap.get('Budget!B5'), '65');
      assert.equal(recalcMap.get('Summary!B1'), '1300');

      // Edit Chinese text in A2
      const editZh = await editProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 1,
        col: 0,
        input: '第一季度核心营收（含税）',
        expectedSha256: editNum.sha256,
        isOwner: true,
        canWrite: true,
        dataRoot,
      });
      assert.equal(editZh.displayText, '第一季度核心营收（含税）');

      // Edit formula in B5 to =B4*0.2 -> 130
      const editFormula = await editProjectSpreadsheetCell(project, {
        relPath,
        sheetIndex: 0,
        row: 4,
        col: 1,
        input: '=B4*0.2',
        expectedSha256: editZh.sha256,
        isOwner: true,
        canWrite: true,
        dataRoot,
      });
      assert.equal(editFormula.isFormula, true);
      assert.equal(editFormula.displayText, '130');

      // Verify styles & column widths survived round-trip on disk
      const savedDisk = readFileSync(absPath);
      const unzipped = unzipSync(savedDisk);
      const stylesXml = new TextDecoder().decode(unzipped['xl/styles.xml']);
      const sheet1Xml = new TextDecoder().decode(unzipped['xl/worksheets/sheet1.xml']);
      assert.equal(stylesXml.includes('FFF3F4F6'), true);
      assert.equal(sheet1Xml.includes('width="24"'), true);

      // Verify Summary sheet persisted recalculated value on reopen
      const sheet1 = await readProjectSpreadsheetSheet(project, {
        relPath,
        sheetIndex: 1,
        isOwner: true,
        canWrite: true,
      });
      assert.equal(sheet1.activeSheetName, 'Summary');
      assert.equal(sheet1.rows[0]?.[1]?.v, '1300');
      assert.equal(sheet1.rows[0]?.[1]?.f, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces stale sha256 conflict, remote sha256 requirement, immutableDirs, excludedSubdirs, ACL, symlink containment, and read-only fallbacks', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-sec-'));
    const outsideDir = join(tmp, 'outside');
    const rootPath = join(tmp, 'project');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(rootPath, '04-Research'), { recursive: true });
    mkdirSync(join(rootPath, 'private'), { recursive: true });
    mkdirSync(join(rootPath, '.tidehand'), { recursive: true });
    writeFileSync(
      join(rootPath, '.tidehand', 'project.json'),
      JSON.stringify({ schemaVersion: 1, immutableDirs: ['04-Research'] }),
    );
    try {
      const project = makeProjectRecord(rootPath);
      const wbBytes = buildRichTestWorkbook();
      writeFileSync(join(rootPath, 'model.xlsx'), wbBytes);
      writeFileSync(join(rootPath, '04-Research', 'filing.xlsx'), wbBytes);
      writeFileSync(join(rootPath, 'private', 'secret.xlsx'), wbBytes);
      writeFileSync(join(outsideDir, 'escape.xlsx'), wbBytes);
      symlinkSync(join(outsideDir, 'escape.xlsx'), join(rootPath, 'escape-link.xlsx'));
      writeFileSync(join(rootPath, 'corrupt.xlsx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]));
      writeFileSync(join(rootPath, 'encrypted.xlsx'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
      writeFileSync(join(rootPath, 'legacy.xls'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));

      // 1. Stale sha256 -> FILE_CONFLICT
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'model.xlsx',
            sheetIndex: 0,
            row: 1,
            col: 1,
            input: '999',
            expectedSha256: 'deadbeef',
            isOwner: true,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_CONFLICT',
      );

      // 2. Remote write without expectedSha256 -> INVALID_FIELD
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'model.xlsx',
            sheetIndex: 0,
            row: 1,
            col: 1,
            input: '999',
            isRemote: true,
            isOwner: true,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );

      // 3. View-only principal -> readSheet marks no_write_permission, editCell throws FORBIDDEN
      const roSheet = await readProjectSpreadsheetSheet(project, {
        relPath: 'model.xlsx',
        isOwner: false,
        canWrite: false,
      });
      assert.equal(roSheet.editable, false);
      assert.equal(roSheet.readOnlyReason, 'no_write_permission');
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'model.xlsx',
            sheetIndex: 0,
            row: 1,
            col: 1,
            input: '999',
            isOwner: false,
            canWrite: false,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
      );

      // 4. immutableDirs -> non-owner collaborator sees immutable_dir and gets IMMUTABLE_SOURCE_DIR
      const immSheet = await readProjectSpreadsheetSheet(project, {
        relPath: '04-Research/filing.xlsx',
        isOwner: false,
        canWrite: true,
      });
      assert.equal(immSheet.editable, false);
      assert.equal(immSheet.readOnlyReason, 'immutable_dir');
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: '04-Research/filing.xlsx',
            sheetIndex: 0,
            row: 1,
            col: 1,
            input: '999',
            isOwner: false,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
      );

      // 5. excludedSubdirs -> anti-oracle FILE_NOT_FOUND on read and write
      await assert.rejects(
        () =>
          readProjectSpreadsheetSheet(project, {
            relPath: 'private/secret.xlsx',
            excludedSubdirs: ['private'],
            isOwner: false,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_NOT_FOUND',
      );
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'private/secret.xlsx',
            sheetIndex: 0,
            row: 1,
            col: 1,
            input: '999',
            excludedSubdirs: ['private'],
            isOwner: false,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_NOT_FOUND',
      );

      // 6. Path traversal & symlink escape -> blocked
      await assert.rejects(
        () =>
          readProjectSpreadsheetSheet(project, { relPath: '../outside/escape.xlsx', isOwner: true, canWrite: true }),
        (err: unknown) => err instanceof HostError,
      );
      await assert.rejects(
        () => readProjectSpreadsheetSheet(project, { relPath: 'escape-link.xlsx', isOwner: true, canWrite: true }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );

      // 7. Corrupt / Encrypted / Legacy .xls graceful read-only fallback
      const corruptRes = await readProjectSpreadsheetSheet(project, {
        relPath: 'corrupt.xlsx',
        isOwner: true,
        canWrite: true,
      });
      assert.equal(corruptRes.editable, false);
      assert.equal(corruptRes.readOnlyReason, 'corrupt_workbook');
      const corruptBefore = readFileSync(join(rootPath, 'corrupt.xlsx'));
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'corrupt.xlsx',
            sheetIndex: 0,
            row: 0,
            col: 0,
            input: 'test',
            isOwner: true,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_NOT_EDITABLE',
      );
      assert.deepEqual(readFileSync(join(rootPath, 'corrupt.xlsx')), corruptBefore);

      const encRes = await readProjectSpreadsheetSheet(project, {
        relPath: 'encrypted.xlsx',
        isOwner: true,
        canWrite: true,
      });
      assert.equal(encRes.editable, false);
      assert.equal(encRes.readOnlyReason, 'encrypted_or_unsupported');

      const xlsRes = await readProjectSpreadsheetSheet(project, {
        relPath: 'legacy.xls',
        isOwner: true,
        canWrite: true,
      });
      assert.equal(xlsRes.editable, false);
      assert.equal(xlsRes.readOnlyReason, 'legacy_xls');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('integrates with Projects RPC handlers, binary file-history snapshots, restore, and serial write queue', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-rpc-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(rootPath, { recursive: true });
    const store = openWorkspace(dataRoot);
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead BOT', archived: false });
    const domain = createProjectsDomain(store, { dataRoot });
    try {
      const created = domain.handlers['projects.create']!({
        name: 'Finance',
        rootPath,
        leadBotId: 'bot_lead',
        templateId: 'blank',
      }) as { project: ProjectRecord };
      const projectId = created.project.id;
      const relPath = 'plan.xlsx';
      const origBytes = buildRichTestWorkbook();
      const origSha = createHash('sha256').update(origBytes).digest('hex');
      writeFileSync(join(rootPath, relPath), origBytes);

      // Edit via RPC handler
      const edited = (await domain.handlers['projects.spreadsheet.editCell']!({
        projectId,
        relPath,
        sheetIndex: 0,
        row: 1,
        col: 1,
        input: '500',
        expectedSha256: origSha,
      })) as { sha256: string; snapshotId?: string; recalculated: Array<{ a1: string; displayText: string }> };
      assert.ok(edited.snapshotId);
      assert.equal(edited.recalculated.find((c) => c.a1 === 'B4')?.displayText, '750');

      // Concurrent serial writes on different cells both succeed cleanly when expectedSha256 is omitted on local
      await Promise.all([
        domain.handlers['projects.spreadsheet.editCell']!({
          projectId,
          relPath,
          sheetIndex: 0,
          row: 1,
          col: 0,
          input: 'Q1 Updated',
        }),
        domain.handlers['projects.spreadsheet.editCell']!({
          projectId,
          relPath,
          sheetIndex: 0,
          row: 2,
          col: 0,
          input: 'Q2 Updated',
        }),
      ]);
      const afterConcurrent = (await domain.handlers['projects.spreadsheet.readSheet']!({
        projectId,
        relPath,
      })) as { rows: Array<Array<{ v: string }>> };
      assert.equal(afterConcurrent.rows[1]?.[0]?.v, 'Q1 Updated');
      assert.equal(afterConcurrent.rows[2]?.[0]?.v, 'Q2 Updated');

      // List & diff binary file history snapshots
      const history = domain.handlers['projects.files.history.list']!({
        projectId,
        relPath,
      }) as { entries: Array<{ id: string; kind?: string; sha256: string }> };
      assert.ok(history.entries.length >= 1);
      const originalSnap = history.entries.find((e) => e.sha256 === origSha);
      assert.ok(originalSnap, 'Pre-edit snapshot of original workbook must exist');
      assert.equal(originalSnap.kind, 'binary');

      const diffRes = domain.handlers['projects.files.history.diff']!({
        projectId,
        relPath,
        snapshotId: originalSnap.id,
      }) as { binary?: boolean; currentBytes?: number; diff: { unifiedDiff: string } };
      assert.equal(diffRes.binary, true);
      assert.equal(typeof diffRes.currentBytes, 'number');
      assert.ok((diffRes.currentBytes ?? 0) > 0);
      assert.match(diffRes.diff.unifiedDiff, /Binary snapshot/);

      // Restore original workbook snapshot via projects.files.history.restore
      const restored = (await domain.handlers['projects.files.history.restore']!({
        projectId,
        relPath,
        snapshotId: originalSnap.id,
      })) as { sha256: string; restoredFromSnapshotId: string };
      assert.equal(restored.sha256, origSha);
      assert.equal(restored.restoredFromSnapshotId, originalSnap.id);

      const afterRestore = (await domain.handlers['projects.spreadsheet.readSheet']!({
        projectId,
        relPath,
      })) as { rows: Array<Array<{ v: string }>> };
      assert.equal(afterRestore.rows[1]?.[1]?.v, '100');
      assert.equal(afterRestore.rows[3]?.[1]?.v, '350');

      // P0-2: projects.files.read populates sha256 for .xlsx files so remote restore always has expectedSha256
      const fileRead = domain.handlers['projects.files.read']!({
        projectId,
        relPath,
      }) as { sha256?: string; ext: string };
      assert.equal(fileRead.ext, '.xlsx');
      assert.equal(fileRead.sha256, origSha);
    } finally {
      domain.closeWatchers();
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-1: blocks ZIP bombs before WASM and enforces bounded grid read window with pagination', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-zipbomb-'));
    const rootPath = join(tmp, 'project');
    mkdirSync(rootPath, { recursive: true });
    try {
      const project = makeProjectRecord(rootPath);

      // 1. High-compression-ratio ZIP bomb (2 MiB zeros -> ~2 KiB compressed, >500x ratio)
      const zeroPayload = new Uint8Array(2 * 1024 * 1024);
      const bombZip = zipSync({ 'xl/worksheets/sheet1.xml': zeroPayload }, { level: 9 });
      writeFileSync(join(rootPath, 'bomb.xlsx'), bombZip);

      const bombSheet = await readProjectSpreadsheetSheet(project, {
        relPath: 'bomb.xlsx',
        isOwner: true,
        canWrite: true,
      });
      assert.equal(bombSheet.editable, false);
      assert.equal(bombSheet.readOnlyReason, 'too_large');
      assert.deepEqual(bombSheet.rows, []);

      await assert.rejects(
        () =>
          readProjectSpreadsheetCell(project, {
            relPath: 'bomb.xlsx',
            sheetIndex: 0,
            row: 0,
            col: 0,
            isOwner: true,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_TOO_LARGE',
      );
      await assert.rejects(
        () =>
          editProjectSpreadsheetCell(project, {
            relPath: 'bomb.xlsx',
            sheetIndex: 0,
            row: 0,
            col: 0,
            input: 'x',
            isOwner: true,
            canWrite: true,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_TOO_LARGE',
      );

      // 2. Bounded grid read window + pagination (rowOffset / colOffset + cell budget cap)
      writeFileSync(join(rootPath, 'budget.xlsx'), buildRichTestWorkbook());
      const page1 = await readProjectSpreadsheetSheet(project, {
        relPath: 'budget.xlsx',
        maxRows: 2,
        maxCols: 2,
        rowOffset: 0,
        colOffset: 0,
        isOwner: true,
        canWrite: true,
      });
      assert.equal(page1.rowOffset, 0);
      assert.equal(page1.colOffset, 0);
      assert.equal(page1.rows.length, 2);
      assert.equal(page1.truncatedRows, true);
      assert.equal(page1.rows[1]?.[1]?.v, '100');

      const page2 = await readProjectSpreadsheetSheet(project, {
        relPath: 'budget.xlsx',
        maxRows: 3,
        maxCols: 2,
        rowOffset: 2,
        colOffset: 0,
        isOwner: true,
        canWrite: true,
      });
      assert.equal(page2.rowOffset, 2);
      assert.equal(page2.rows[0]?.[1]?.v, '250');
      assert.equal(page2.rows[1]?.[1]?.v, '350');
      assert.equal(page2.rows[1]?.[1]?.f, true);

      // Requesting 250x50 (=12,500 cells) is bounded by the 5,000-cell local window budget
      const bounded = await readProjectSpreadsheetSheet(project, {
        relPath: 'budget.xlsx',
        maxRows: 250,
        maxCols: 50,
        isOwner: true,
        canWrite: true,
      });
      assert.ok(bounded.rows.length * (bounded.rows[0]?.length ?? 1) <= 5_000);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-2 & P1-5: serializes binary restore with editCell, validates target type/size, and rejects non-string input or bad coordinates', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-p12-p15-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(rootPath, { recursive: true });
    const store = openWorkspace(dataRoot);
    store.put(STORE_TABLES.bots, { id: 'bot_lead', name: 'Lead BOT', archived: false });
    const domain = createProjectsDomain(store, { dataRoot });
    try {
      const created = domain.handlers['projects.create']!({
        name: 'Validation',
        rootPath,
        leadBotId: 'bot_lead',
        templateId: 'blank',
      }) as { project: ProjectRecord };
      const projectId = created.project.id;
      const relPath = 'plan.xlsx';
      const origBytes = buildRichTestWorkbook();
      const origSha = createHash('sha256').update(origBytes).digest('hex');
      writeFileSync(join(rootPath, relPath), origBytes);

      // P1-5: Non-string `input` throws INVALID_FIELD (never coerces to '')
      for (const badInput of [undefined, null, 123, { value: '1' }, ['1']]) {
        await assert.rejects(
          async () =>
            await domain.handlers['projects.spreadsheet.editCell']!({
              projectId,
              relPath,
              sheetIndex: 0,
              row: 1,
              col: 1,
              input: badInput,
            }),
          (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
        );
      }

      // P1-5: Non-integer coordinates throw INVALID_FIELD
      for (const badCoords of [
        { sheetIndex: '0', row: 1, col: 1 },
        { sheetIndex: 0, row: 1.5, col: 1 },
        { sheetIndex: 0, row: -1, col: 1 },
        { sheetIndex: 0, row: 1, col: Number.NaN },
      ]) {
        await assert.rejects(
          async () =>
            await domain.handlers['projects.spreadsheet.editCell']!({
              projectId,
              relPath,
              ...badCoords,
              input: '42',
            }),
          (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
        );
      }

      // Verify original cell was NOT wiped by any rejected call
      const unchanged = (await domain.handlers['projects.spreadsheet.readCell']!({
        projectId,
        relPath,
        sheetIndex: 0,
        row: 1,
        col: 1,
      })) as { input: string };
      assert.equal(unchanged.input, '100');

      // Empty string '' IS valid and clears a cell
      const cleared = (await domain.handlers['projects.spreadsheet.editCell']!({
        projectId,
        relPath,
        sheetIndex: 0,
        row: 1,
        col: 1,
        input: '',
      })) as { displayText: string; snapshotId?: string };
      assert.equal(cleared.displayText, '');
      assert.ok(cleared.snapshotId);

      // P1-2: Concurrent editCell + binary history.restore serialize cleanly without corrupting the file
      const history = domain.handlers['projects.files.history.list']!({
        projectId,
        relPath,
      }) as { entries: Array<{ id: string; sha256: string }> };
      const origSnap = history.entries.find((e) => e.sha256 === origSha);
      assert.ok(origSnap);

      await Promise.all([
        domain.handlers['projects.spreadsheet.editCell']!({
          projectId,
          relPath,
          sheetIndex: 0,
          row: 1,
          col: 0,
          input: 'Concurrent Label',
        }),
        domain.handlers['projects.files.history.restore']!({
          projectId,
          relPath,
          snapshotId: origSnap.id,
        }),
      ]);
      // Workbook remains valid and readable after concurrent edit + restore
      const afterRace = (await domain.handlers['projects.spreadsheet.readSheet']!({
        projectId,
        relPath,
      })) as { editable: boolean; sheetNames: string[] };
      assert.equal(afterRace.editable, true);
      assert.deepEqual(afterRace.sheetNames, ['Budget', 'Summary']);

      // P1-2: Restoring onto a >25 MiB target file is rejected with FILE_TOO_LARGE
      truncateSync(join(rootPath, relPath), 26 * 1024 * 1024);
      await assert.rejects(
        async () =>
          await domain.handlers['projects.files.history.restore']!({
            projectId,
            relPath,
            snapshotId: origSnap.id,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'FILE_TOO_LARGE',
      );

      // P1-2: Restoring onto a directory instead of a regular file is rejected with INVALID_FIELD
      rmSync(join(rootPath, relPath), { force: true });
      mkdirSync(join(rootPath, relPath), { recursive: true });
      await assert.rejects(
        async () =>
          await domain.handlers['projects.files.history.restore']!({
            projectId,
            relPath,
            snapshotId: origSnap.id,
          }),
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
    } finally {
      domain.closeWatchers();
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-3: binary snapshots use an independent quota and coalesce rapid edits so text File History snapshots are never evicted', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-xlsx-p13-'));
    const dataRoot = join(tmp, 'data');
    const rootPath = join(tmp, 'project');
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(rootPath, { recursive: true });
    try {
      const project = makeProjectRecord(rootPath);
      writeFileSync(join(rootPath, 'notes.md'), '# Initial notes\n');
      writeFileSync(join(rootPath, 'big.xlsx'), buildRichTestWorkbook());

      // Capture text File History snapshot first (older timestamp)
      const textSnap = captureProjectFileSnapshot({
        dataRoot,
        project,
        relPath: 'notes.md',
        beforeContent: '# Version 1\nImportant research notes\n',
        afterContent: '# Version 2\nImportant research notes\n',
        source: 'desktop',
        nowMs: 1_000_000,
      });
      assert.ok(textSnap);

      // Capture 4 large binary snapshots (4 * 15 MiB = 60 MiB > 50 MiB binary quota) at newer timestamps
      const baseChunk = Buffer.alloc(15 * 1024 * 1024, 0x41);
      for (let i = 0; i < 4; i++) {
        const before = Buffer.from(baseChunk);
        before[0] = i;
        const after = Buffer.from(baseChunk);
        after[0] = i + 100;
        const snap = captureProjectBinaryFileSnapshot({
          dataRoot,
          project,
          relPath: 'big.xlsx',
          beforeBytes: before,
          afterBytes: after,
          source: 'desktop',
          summary: `Edit #${i + 1}`,
          nowMs: 2_000_000 + i * 10 * 60 * 1000,
        });
        assert.ok(snap);
      }

      // Text snapshot MUST survive intact despite >50 MiB of binary snapshots
      const textHistory = listProjectFileHistory({
        dataRoot,
        project,
        relPath: 'notes.md',
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.equal(textHistory.entries.length, 1);
      assert.equal(textHistory.entries[0]?.id, textSnap.id);

      // Binary snapshots are independently bounded to <= 50 MiB (at most 3 x 15 MiB = 45 MiB)
      const binHistory = listProjectFileHistory({
        dataRoot,
        project,
        relPath: 'big.xlsx',
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.ok(binHistory.entries.length <= 3);
      const binTotal = binHistory.entries.reduce((sum, e) => sum + e.bytes, 0);
      assert.ok(binTotal <= 50 * 1024 * 1024);

      // Rapid sequential editProjectSpreadsheetCell calls within 5 minutes coalesce into a single pre-edit snapshot
      writeFileSync(join(rootPath, 'coalesce.xlsx'), buildRichTestWorkbook());
      const firstEdit = await editProjectSpreadsheetCell(project, {
        relPath: 'coalesce.xlsx',
        sheetIndex: 0,
        row: 1,
        col: 1,
        input: '111',
        isOwner: true,
        canWrite: true,
        dataRoot,
        nowMs: 5_000_000,
      });
      const secondEdit = await editProjectSpreadsheetCell(project, {
        relPath: 'coalesce.xlsx',
        sheetIndex: 0,
        row: 2,
        col: 1,
        input: '222',
        isOwner: true,
        canWrite: true,
        dataRoot,
        nowMs: 5_005_000,
      });
      assert.equal(secondEdit.snapshotId, firstEdit.snapshotId);
      const coalesceHistory = listProjectFileHistory({
        dataRoot,
        project,
        relPath: 'coalesce.xlsx',
        resolveSafePath: resolveSafeProjectPath,
      });
      assert.equal(coalesceHistory.entries.length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
