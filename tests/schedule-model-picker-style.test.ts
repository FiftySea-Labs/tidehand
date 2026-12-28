import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.cwd();

function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

test('ModelPicker co-locates self-contained styles, container query, and cold-start row-secondary reveal', () => {
  const tsx = read('src/renderer/features/settings/ModelPicker.tsx');
  const css = read('src/renderer/features/settings/styles/model-picker.css');

  assert.match(tsx, /import\s+['"]\.\/styles\/model-picker\.css['"];/);
  assert.match(css, /\.model-picker\s*\{[^}]*width:\s*100%;/s);
  assert.match(css, /\.model-picker-control\s*>\s*span\s*\{[^}]*font-weight:\s*500;/s);
  assert.match(css, /\.model-picker-trigger\s*>\s*\.icon\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;/s);
  assert.match(css, /\.model-picker-trigger\[aria-expanded="true"\]\s*>\s*\.icon\s*\{[^}]*rotate\(180deg\)/s);
  assert.match(css, /\.model-picker-panel\s*\{[^}]*container-type:\s*inline-size;/s);
  assert.match(css, /@container\s*\(max-width:\s*480px\)\s*\{[^}]*\.model-picker-body/s);
  assert.match(
    css,
    /@media\s*\(hover:\s*hover\)\s*\{[^}]*\.picker-option-row\s+\.picker-star-btn\.row-secondary\s*\{[^}]*opacity:\s*0;/s,
  );
});

test('Schedule and ModelPicker modals use modal-wide and full-width ModelPicker containers', () => {
  const desktopSchedules = read('src/renderer/features/operations/DesktopSchedules.tsx');
  const entityAutomation = read('src/renderer/features/operations/EntityAutomationSection.tsx');
  const appDialogs = read('src/renderer/app/AppDialogs.tsx');
  const entityActions = read('src/renderer/app/EntityActionsContext.tsx');
  const flowPageModals = read('src/renderer/features/flows/page/FlowPageModals.tsx');
  const flowStart = read('src/renderer/features/flows/FlowStartModal.tsx');
  const flowsCss = read('src/renderer/features/flows/flows.css');
  const modelConnections = read('src/renderer/features/settings/ModelConnections.tsx');
  const batchSwitch = read('src/renderer/features/settings/BatchModelSwitchModal.tsx');

  // Every <Modal> wrapping <ScheduleEditor> in DesktopSchedules must be modal-wide (duplicate, new, edit).
  const scheduleModalMatches = desktopSchedules.match(/class="modal-wide"/g) ?? [];
  assert.equal(scheduleModalMatches.length, 3, 'All 3 ScheduleEditor modals in DesktopSchedules must use modal-wide');

  // EntityAutomationSection keeps both new and edit schedule modals wide.
  const entityWideMatches = entityAutomation.match(/class="modal-wide"/g) ?? [];
  assert.ok(entityWideMatches.length >= 2, 'EntityAutomationSection schedule modals must use modal-wide');

  // AppDialogs widens newSchedule and newFlow modals; edit Flow basics modals match.
  assert.match(appDialogs, /props\.dialog === 'newSchedule' \|\| props\.dialog === 'newFlow'\s*\?\s*'modal-wide'/);
  assert.match(entityActions, /title=\{t\('desktop\.flows\.editBasics'\)\}\s+class="modal-wide"/);
  assert.match(flowPageModals, /title=\{t\('desktop\.flows\.editBasics'\)\}\s+class="modal-wide"/);

  // FlowStartModal widens when override picker is open and stretches ModelPicker to full width.
  assert.match(flowStart, /class=\{showOverride\(\)\s*\?\s*'modal-wide'\s*:\s*undefined\}/);
  assert.match(flowsCss, /\.flow-start-override\s*\{[^}]*justify-items:\s*stretch;/s);

  // ModelConnections default picker and BatchModelSwitchModal use modal-wide without duplicate labels.
  assert.match(modelConnections, /title=\{t\('desktop\.base\.defaultModel'\)\}\s+class="modal-wide"/);
  assert.match(batchSwitch, /title=\{t\('desktop\.batchSwitch\.title'\)\}\s+class="modal-wide"/);
  assert.doesNotMatch(batchSwitch, /class="setting-row batch-switch-target-row"/);
});
