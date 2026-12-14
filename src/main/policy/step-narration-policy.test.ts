import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectNonArchivingToolContext,
  isDeliveryProseText,
  isNonArchivingToolName,
  isToolCallWrapperName,
  shouldPreserveProseBeforeTool,
} from './step-narration-policy';

test('isNonArchivingToolName recognizes inline UI, attachment, and turn-closing sidecar tools across prefixes, wrappers, and bridged aliases', () => {
  const bridge = {
    exposedNameFor: (name: string) => {
      if (name === 'open_settings_link') return 'tidehand_12';
      if (name === 'schedule_set_open_item') return 'tidehand_13';
      if (name === 'tool_call') return 'tidehand_0';
      if (name === 'invoke_flow_tool') return 'tidehand_1';
      return undefined;
    },
  };
  const { exposedNonArchivingNames, exposedToolCallNames } = collectNonArchivingToolContext(bridge);

  for (const name of [
    'render_interactive_card',
    'render_html_preview',
    'open_settings_link',
    'offer_mobile_actions',
    'attach_file',
    'settings.open_settings_link',
    'presentation.attach_file',
    'mcp__tidehand__open_settings_link',
    'tidehand:offer_mobile_actions',
    'tidehand_12',
    'mcp__tidehand__tidehand_12',
  ]) {
    assert.equal(
      isNonArchivingToolName(name, undefined, exposedNonArchivingNames, exposedToolCallNames),
      true,
      `expected ${name} to be non-archiving`,
    );
  }

  for (const name of [
    'schedule_set_open_item',
    'schedule.schedule_set_open_item',
    'propose_memory',
    'memory.propose_memory',
    'memory_history.propose_memory',
    'review_propose_memory',
    'propose_skill_learning',
    'proactive_emit_feedback',
    'proactive_queue_briefing',
    'schedule_report_no_update',
    'schedule_report_failure',
    'flow_report_no_update',
    'flow_bot.flow_report_no_update',
    'proactive_stay_silent',
    'tidehand_13',
    'mcp__tidehand__settings.open_settings_link',
  ]) {
    assert.equal(
      isNonArchivingToolName(name, undefined, exposedNonArchivingNames, exposedToolCallNames),
      true,
      `expected ${name} to be non-archiving`,
    );
  }

  assert.equal(isToolCallWrapperName('tool_call', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('meta.tool_call', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('mcp__tidehand__meta.tool_call', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('mcp__tidehand__tool_call', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('tidehand_0', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('invoke_flow_tool', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('tidehand_1', exposedToolCallNames), true);
  assert.equal(isToolCallWrapperName('tidehand_run_tool', exposedToolCallNames), true);
  assert.equal(
    isNonArchivingToolName('tool_call', { name: 'open_settings_link' }, exposedNonArchivingNames, exposedToolCallNames),
    true,
  );
  assert.equal(
    isNonArchivingToolName('tool_call', { tool: 'open_settings_link' }, exposedNonArchivingNames, exposedToolCallNames),
    true,
  );
  assert.equal(
    isNonArchivingToolName(
      'mcp__tidehand__meta.tool_call',
      { name: 'open_settings_link' },
      exposedNonArchivingNames,
      exposedToolCallNames,
    ),
    true,
  );
  assert.equal(
    isNonArchivingToolName(
      'tidehand_run_tool',
      { name: 'open_settings_link' },
      exposedNonArchivingNames,
      exposedToolCallNames,
    ),
    true,
  );
  assert.equal(
    isNonArchivingToolName(
      'tidehand_0',
      { name: 'schedule_set_open_item' },
      exposedNonArchivingNames,
      exposedToolCallNames,
    ),
    true,
  );
  assert.equal(
    isNonArchivingToolName(
      'invoke_flow_tool',
      { toolName: 'open_settings_link' },
      exposedNonArchivingNames,
      exposedToolCallNames,
    ),
    true,
  );

  for (const name of ['read_file', 'write_file', 'run_shell', 'web_fetch', 'browser_open', 'html_preview']) {
    assert.equal(
      isNonArchivingToolName(name, undefined, exposedNonArchivingNames, exposedToolCallNames),
      false,
      `expected working tool ${name} to remain archivable`,
    );
  }
  assert.equal(
    isNonArchivingToolName('tool_call', { name: 'run_shell' }, exposedNonArchivingNames, exposedToolCallNames),
    false,
  );
});

test('isDeliveryProseText protects structured/long final answers while allowing brief pre-tool working chatter to archive', () => {
  assert.equal(isDeliveryProseText(''), false);
  assert.equal(isDeliveryProseText('我先看一下之前的记录和工作区状态。'), false);
  assert.equal(isDeliveryProseText('Now checking the setup-guide changelog and Memories DB schema.'), false);
  assert.equal(
    isDeliveryProseText(
      'Comparison complete. The diff is narrow and confirmed against the API:\n\n| Key | Change |\n|---|---|\n| status | active -> done |',
    ),
    false,
    'brief <500-char intermediate comparison table should still fold cleanly',
  );
  assert.equal(
    isDeliveryProseText('Checked two files:\n- a.ts\n- b.ts\nNow applying the edit.'),
    false,
    'short 2-bullet working note should still fold cleanly',
  );
  assert.equal(
    isDeliveryProseText('先跑一段命令检查版本：\n```bash\n# check version\nls -la\n```'),
    false,
    'hash comments inside fenced code blocks must not be mistaken for Markdown headings',
  );

  assert.equal(isDeliveryProseText(`]<]minimax[>[<invoke name="tool_call">${'x'.repeat(800)}`), false);
  assert.equal(isDeliveryProseText(`<tool_call name="run_shell">${'y'.repeat(700)}</tool_call>`), false);
  assert.equal(
    isDeliveryProseText(
      `## 排查报告\n\n在解析器中我们检查了 \`<tool_call>\` 与 \`<invoke>\` 标签，并在围栏代码块中验证了示例：\n\`\`\`xml\n<tool_call name="demo" />\n\`\`\`\n${'详细说明。'.repeat(120)}`,
    ),
    true,
    'technical reports quoting `<tool_call>` / `<invoke>` inside code spans or fences must stay protected',
  );
  assert.equal(
    isDeliveryProseText(
      [
        '核查完成，本次客户端更新能力与限制的详细结论如下，供你参考确认：',
        '1、本机桌面端版本为 0.1.15，已与远端 GitHub Releases 接口返回结果以及应用内 app-update.yml 更新源配置逐项核对确认一致，目前无需再次下载覆盖安装包。',
        '2、本地缓存目录 ~/Library/Caches/tidehand-updater 中的更新包签名校验和完整，目前处于已安装生效状态，应用自带的自动更新器会负责后续下载与替换流程。',
        '3、自动重启涉及当前正在运行的所有 BOT 会话与 Electron 主进程退出，为了避免中断后台定时任务，仅会在你明确确认当前无在跑任务后通过独立后台脚本安全执行。',
        '• 如需每日自动巡检新版本并在有新发布时推送提醒，我可以直接帮你创建静默定时检查规则。',
      ].join('\n'),
    ),
    true,
    'CJK numbered list markers (1、 / • ) >=250 chars should be recognized as delivery prose',
  );

  assert.equal(isDeliveryProseText('a'.repeat(600)), true);
  assert.equal(isDeliveryProseText('## 结论\n已完成检查，当前已是最新版本。'), true);
  assert.equal(isDeliveryProseText('渲染结果如下：\n![preview](https://example.com/chart.png)'), true);
  assert.equal(isDeliveryProseText('<img src="data:image/png;base64,abc" alt="chart" />'), true);
  assert.equal(
    isDeliveryProseText(`${'详情说明：'.repeat(100)}\n\n| 标的 | 状态 |\n|---|---|\n| AAPL | 观察 |`),
    true,
    'substantial >=500-char table report should be preserved',
  );
  assert.equal(
    isDeliveryProseText(
      [
        '**分三件事说：查得到、能给你确认，但不能由我自己重启安装。**',
        '- 本机版本：`/Applications/TideHand.app` 的 `CFBundleShortVersionString = 0.1.15`，安装包签名与缓存目录均已核对完成。',
        '- 更新源：应用内 `Resources/app-update.yml` 指向 GitHub Releases（`FiftySea-Labs/tidehand`），刚刚实测接口返回 latest = v0.1.15。',
        '- 结论：当前已是最新版，不需要更新；下载安装与重启属于客户端 UI 权限，我不会自行强杀当前 Electron 主进程，避免打断其他正在运行的任务。',
      ].join('\n'),
    ),
    true,
    'multi-item structured answer >=250 chars should be preserved',
  );

  assert.equal(
    shouldPreserveProseBeforeTool({
      toolName: 'open_settings_link',
      text: '更新与关于页入口如下：',
    }),
    true,
  );
  assert.equal(
    shouldPreserveProseBeforeTool({
      toolName: 'run_shell',
      text: '## 完整分析\n以下是详细核查结果。',
    }),
    true,
  );
  assert.equal(
    shouldPreserveProseBeforeTool({
      toolName: 'run_shell',
      text: '先查一下版本号。',
    }),
    false,
  );
});
