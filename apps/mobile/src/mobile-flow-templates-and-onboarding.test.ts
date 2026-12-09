import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hydrateEditableFlowFields,
  normalizeMobileFlowTemplate,
  normalizeMobileFlowTemplates,
} from './features/flows/flowStore';
import {
  buildMobileBotTemplateBlueprint,
  buildMobileFlowTemplateBlueprint,
  ensureMobileBlueprintBot,
  ensureMobileBlueprintFlow,
  fallbackMobileBotTemplates,
  fallbackMobileFlowTemplates,
} from './features/onboarding/onboardingTypes';

test('normalizeMobileFlowTemplates localizes host flows.templates nameKey and descriptionKey payloads', () => {
  const rawHostTemplates = [
    {
      id: 'code-risk-audit',
      category: 'dev',
      nameKey: 'presets.flowTemplate.codeRiskAudit.name',
      descriptionKey: 'presets.flowTemplate.codeRiskAudit.description',
      goal: 'Inspect target code files.',
      steps: [{ id: 's1', instruction: 'Read target files.', required: true, kind: 'instruction' }],
      inputFields: [{ name: 'targetDir', type: 'directory', required: false }],
      output: 'JSON array',
      outputMode: 'table',
      completion: 'Cite evidence',
      silentWhenNoUpdate: false,
    },
    {
      id: 'topic-intelligence-radar',
      category: 'radar',
      nameKey: 'presets.flowTemplate.topicRadar.name',
      descriptionKey: 'presets.flowTemplate.topicRadar.description',
      goal: 'Collect updates.',
      steps: [{ id: 's1', instruction: 'Gather updates.', required: true, kind: 'instruction' }],
      inputFields: [
        { name: 'topic', type: 'text', required: true },
        { name: 'referenceFile', type: 'file', required: false },
      ],
      output: 'Digest',
      outputMode: 'markdown',
      completion: 'Grounded',
      silentWhenNoUpdate: true,
    },
  ];

  const zhTemplates = normalizeMobileFlowTemplates(rawHostTemplates, 'zh-CN');
  assert.equal(zhTemplates.length, 2);
  assert.equal(zhTemplates[0]?.name, '代码与改动风险预审');
  assert.ok((zhTemplates[0]?.description ?? '').includes('检查指定目录'));
  assert.equal(zhTemplates[1]?.name, '主题动态雷达');
  assert.equal(zhTemplates[1]?.silentWhenNoUpdate, true);
  assert.equal(hydrateEditableFlowFields(zhTemplates[1]?.inputFields).length, 2);

  const enTemplates = normalizeMobileFlowTemplates(rawHostTemplates, 'en');
  assert.equal(enTemplates[0]?.name, 'Code & Change Risk Audit');
  assert.equal(enTemplates[1]?.name, 'Topic Intelligence Radar');

  // Unknown key or missing name still safely falls back to id (never undefined -> never crashes name.trim()).
  const fallbackOnly = normalizeMobileFlowTemplate(
    { id: 'custom-tpl', nameKey: 'unknown.missing.key', goal: 'Go' },
    'en',
  );
  assert.equal(fallbackOnly?.name, 'custom-tpl');
  assert.equal(fallbackOnly?.name.trim(), 'custom-tpl');
});

test('mobile Flow guided templates produce Flow blueprints with steps, edges, and file inputs', () => {
  const flows = fallbackMobileFlowTemplates('zh-CN');
  assert.equal(flows.length, 4);

  const radar = flows.find((tpl) => tpl.id === 'topic-intelligence-radar');
  assert.ok(radar);
  const blueprint = buildMobileFlowTemplateBlueprint(radar, 'zh-CN');
  assert.equal(blueprint.recommendedKind, 'flow');
  assert.equal(blueprint.source, 'template');
  assert.equal(blueprint.flow?.name, '主题动态雷达');
  assert.equal(blueprint.flow?.steps.length, 2);
  assert.equal(blueprint.flow?.edges?.length, 1);
  assert.equal(blueprint.flow?.silentWhenNoUpdate, true);
  assert.ok(blueprint.flow?.inputFields?.some((field) => field.name === 'referenceFile' && field.type === 'file'));
  assert.ok(blueprint.bot.name.length > 0);
});

test('ensureMobileBlueprintFlow upgrades BOT-only blueprints cleanly when switching to or enforcing Flow', () => {
  const botTpl = fallbackMobileBotTemplates('en')[0]!;
  const botBp = buildMobileBotTemplateBlueprint(botTpl, 'en');
  assert.equal(botBp.recommendedKind, 'bot');
  assert.equal(botBp.flow, undefined);

  const upgraded = ensureMobileBlueprintFlow(botBp, 'en');
  assert.equal(upgraded.recommendedKind, 'flow');
  assert.ok(upgraded.flow);
  assert.equal(upgraded.flow.name, botBp.bot.name);
  assert.equal(upgraded.flow.steps.length, 1);

  const switchedBack = ensureMobileBlueprintBot(upgraded, 'en');
  assert.equal(switchedBack.recommendedKind, 'bot');
  assert.notEqual(switchedBack.kindReason, upgraded.kindReason);
});
