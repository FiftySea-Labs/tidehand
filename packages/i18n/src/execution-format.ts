import type { SupportedLocale } from './locale';

export interface SystemNoticePayload {
  code: string;
  params?: Record<string, string | number>;
}

const BUILTIN_TOOL_LABELS: Record<string, { zh: string; en: string }> = {
  // Discovery & capabilities
  tool_search: { zh: '查找内置工具', en: 'Search built-in tools' },
  tool_describe: { zh: '查看工具参数说明', en: 'Inspect tool schema' },
  tool_call: { zh: '调用延迟工具', en: 'Run deferred tool' },
  read_tool_result: { zh: '读取工具缓存结果', en: 'Read cached tool output' },
  app_capabilities: { zh: '查询应用能力与设置', en: 'Inspect TideHand capabilities & settings' },
  app_settings_update: { zh: '更新应用设置', en: 'Update TideHand setting' },
  app_settings_reset: { zh: '重置应用设置', en: 'Reset TideHand setting' },
  open_settings_link: { zh: '打开设置入口', en: 'Link to Settings' },

  // Workspace, files & docs
  read_file: { zh: '读取文件', en: 'Read file' },
  write_file: { zh: '写入文件', en: 'Write file' },
  edit_file: { zh: '编辑文件', en: 'Edit file' },
  delete_file: { zh: '删除文件', en: 'Delete file' },
  list_directory: { zh: '查看目录', en: 'List folder' },
  list_files: { zh: '列出工作区文件', en: 'List workspace files' },
  search_files: { zh: '搜索工作区文件', en: 'Search workspace files' },
  project_search: { zh: '检索项目全文', en: 'Search project files' },
  project_memory_read: { zh: '读取项目共享记忆', en: 'Read project shared memory' },
  project_memory_write: { zh: '更新项目共享记忆', en: 'Update project shared memory' },
  project_memory_propose: { zh: '提议项目记忆更新', en: 'Propose project memory update' },
  find_files: { zh: '查找文件', en: 'Find files' },
  grep_files: { zh: '检索文件内容', en: 'Search text' },
  attach_file: { zh: '发送附件', en: 'Attach file' },
  read_image: { zh: '查看图片', en: 'Inspect image' },
  generate_image: { zh: '生成图片', en: 'Generate image' },
  docs_inspect_pdf: { zh: '解析 PDF 文档', en: 'Inspect PDF document' },
  docs_read_sheet: { zh: '读取电子表格', en: 'Read spreadsheet' },
  docs_read_docx: { zh: '读取 Word 文档', en: 'Read Word document' },
  docs_read_pptx: { zh: '读取 PPT 演示文稿', en: 'Read PowerPoint deck' },
  docs_read_epub: { zh: '读取 EPUB 电子书', en: 'Read EPUB ebook' },
  docs_make_xlsx: { zh: '生成 Excel 表格', en: 'Create Excel spreadsheet' },
  docs_make_docx: { zh: '生成 Word 文档', en: 'Create Word document' },
  docs_make_pptx: { zh: '生成 PPT 演示文稿', en: 'Create PowerPoint deck' },
  docs_render_pdf: { zh: '生成 PDF 文档', en: 'Render PDF document' },
  code_outline: { zh: '提取代码结构大纲', en: 'Extract code outline' },
  code_references: { zh: '查找代码引用', en: 'Find code references' },

  // Execution, network, SSH & Android
  run_shell: { zh: '执行终端命令', en: 'Run shell command' },
  terminal_start: { zh: '启动后台终端', en: 'Start background terminal' },
  terminal_read: { zh: '读取终端输出', en: 'Read terminal output' },
  terminal_write: { zh: '向终端写入输入', en: 'Write to terminal' },
  terminal_stop: { zh: '停止后台终端', en: 'Stop background terminal' },
  http_request: { zh: '请求网络接口', en: 'HTTP request' },
  web_search: { zh: '搜索网页', en: 'Search web' },
  web_fetch: { zh: '读取网页', en: 'Read webpage' },
  fetch_url: { zh: '读取网页', en: 'Read webpage' },
  ssh_list_hosts: { zh: '查看 SSH 主机', en: 'List SSH hosts' },
  ssh_manage_host: { zh: '管理 SSH 主机', en: 'Manage SSH host' },
  ssh_exec: { zh: '执行远程 SSH 命令', en: 'Run SSH command' },
  android_list_devices: { zh: '查看 Android 设备', en: 'List Android devices' },
  android_device_state: { zh: '检查 Android 屏幕', en: 'Inspect Android screen' },
  android_act: { zh: '操作 Android 设备', en: 'Control Android device' },

  // Browser
  browser_open: { zh: '在浏览器中打开', en: 'Open page in browser' },
  browser_navigate: { zh: '在浏览器中打开', en: 'Open page in browser' },
  browser_snapshot: { zh: '查看网页结构', en: 'Inspect browser page' },
  browser_act: { zh: '操作网页元素', en: 'Browser action' },
  browser_read: { zh: '读取网页正文', en: 'Read browser page text' },
  browser_screenshot: { zh: '截取网页画面', en: 'Capture browser screenshot' },
  browser_tabs: { zh: '管理浏览器标签页', en: 'Manage browser tabs' },
  browser_dialog: { zh: '处理网页弹窗', en: 'Handle browser dialog' },
  browser_console_network: { zh: '检查网页诊断信息', en: 'Inspect browser diagnostics' },
  browser_evaluate: { zh: '执行网页脚本', en: 'Evaluate browser script' },
  browser_handoff: { zh: '移交浏览器操作', en: 'Hand off browser to user' },
  browser_upload: { zh: '在网页中上传文件', en: 'Upload file in browser' },
  browser_fill_secret: { zh: '填入加密凭据', en: 'Fill Vault secret in browser' },
  browser_run_script: { zh: '运行浏览器自动化脚本', en: 'Run browser automation script' },
  browser_export_pdf: { zh: '导出网页为 PDF', en: 'Export browser page to PDF' },
  browser_click: { zh: '点击网页元素', en: 'Click in browser' },
  browser_type: { zh: '在网页中输入内容', en: 'Type in browser' },
  browser_close: { zh: '关闭浏览器标签页', en: 'Close browser tab' },

  // Delegation, BOTs, groups & channels
  invoke_bot: { zh: '调用助手', en: 'Call BOT' },
  delegate_to_bot: { zh: '委派助手处理', en: 'Delegate to BOT' },
  list_bots: { zh: '查看助手列表', en: 'List BOTs' },
  create_bot: { zh: '创建助手', en: 'Create BOT' },
  get_bot: { zh: '查看助手配置', en: 'Inspect BOT' },
  update_bot: { zh: '更新助手配置', en: 'Update BOT' },
  archive_bot: { zh: '归档助手', en: 'Archive BOT' },
  manage_bot_group: { zh: '管理助手分组', en: 'Manage BOT group' },
  start_bot_task: { zh: '启动后台助手任务', en: 'Start background BOT task' },
  get_bot_task: { zh: '查看后台助手任务', en: 'Check background BOT task' },
  cancel_bot_task: { zh: '取消后台助手任务', en: 'Cancel background BOT task' },
  start_side_task: { zh: '启动并行支线任务', en: 'Start side task' },
  message_side_task: { zh: '向后台任务追加消息', en: 'Follow up on side task' },
  run_subagent: { zh: '运行动态子代理', en: 'Run subagent' },
  manage_group_chat: { zh: '管理群聊', en: 'Manage group chat' },
  group_handoff: { zh: '群聊顺序接力', en: 'Hand off in group chat' },
  channel_list_targets: { zh: '查看外部 IM 会话目标', en: 'List external IM targets' },
  channel_send_message: { zh: '发送外部 IM 消息', en: 'Send external IM message' },
  channel_send_file: { zh: '发送外部 IM 文件', en: 'Send external IM file' },

  // User interaction & UI blocks
  ask_user: { zh: '向你确认信息', en: 'Ask user for clarification' },
  withdraw_ask_user: { zh: '撤回待确认问题', en: 'Withdraw pending question' },
  request_user_location: { zh: '请求当前位置', en: 'Request user location' },
  offer_mobile_actions: { zh: '提供手机快捷操作', en: 'Offer mobile quick actions' },
  render_interactive_card: { zh: '生成交互卡片', en: 'Render interactive card' },
  render_html_preview: { zh: '渲染 HTML 预览', en: 'Render HTML preview' },
  render_html_artifact: { zh: '渲染 HTML 预览', en: 'Render HTML preview' },
  html_preview: { zh: '预览 HTML 作品', en: 'Preview HTML artifact' },

  // Schedules
  schedule_create: { zh: '创建定时任务', en: 'Create schedule' },
  schedule_update: { zh: '更新定时任务', en: 'Update schedule' },
  schedule_delete: { zh: '删除定时任务', en: 'Delete schedule' },
  schedule_list: { zh: '查看定时任务', en: 'List schedules' },
  schedule_get: { zh: '查看定时任务详情', en: 'Inspect schedule' },
  schedule_set_enabled: { zh: '切换定时任务开关', en: 'Toggle schedule' },
  schedule_run_now: { zh: '立即运行定时任务', en: 'Run schedule now' },
  schedule_trigger: { zh: '立即运行定时任务', en: 'Run schedule now' },
  schedule_set_open_item: { zh: '记录待跟进事项', en: 'Record open item' },
  schedule_report_no_update: { zh: '汇报暂无新变化', en: 'Report no update' },
  schedule_report_failure: { zh: '报告定时任务故障', en: 'Report schedule failure' },

  // Flows
  create_flow: { zh: '创建流程', en: 'Create Flow' },
  update_flow: { zh: '更新流程', en: 'Update Flow' },
  delete_flow: { zh: '删除流程', en: 'Delete Flow' },
  list_flows: { zh: '查看流程列表', en: 'List Flows' },
  get_flow: { zh: '查看流程定义', en: 'Inspect Flow' },
  list_flow_runs: { zh: '查看流程运行记录', en: 'List Flow runs' },
  get_flow_run: { zh: '查看流程运行详情', en: 'Inspect Flow run' },
  invoke_flow: { zh: '运行流程', en: 'Run Flow' },
  invoke_flow_tool: { zh: '执行流程工具', en: 'Run Flow tool' },
  run_flow: { zh: '运行流程', en: 'Run Flow' },
  flow_report_no_update: { zh: '汇报暂无新变化', en: 'Report no update' },
  flow_request_approval: { zh: '流程审批确认', en: 'Flow approval checkpoint' },

  // Proactive / Initiative, waits, watchers & webhooks
  proactive_emit_feedback: { zh: '发送主动提醒', en: 'Share proactive update' },
  proactive_stay_silent: { zh: '保持静默（暂无变化）', en: 'Stay silent (no update)' },
  proactive_queue_briefing: { zh: '加入稍后简报', en: 'Queue for next briefing' },
  proactive_recent_activity: { zh: '查看主动留心记录', en: 'Inspect Initiative log' },
  proactive_checklist_manage: { zh: '更新主动关注清单', en: 'Update Initiative focus' },
  proactive_manage_focus: { zh: '管理关注项', en: 'Manage focus items' },
  proactive_manage_loop: { zh: '更新跟进事项', en: 'Update open loop' },
  await_event: { zh: '注册异步事件等待', en: 'Register async event wait' },
  list_waits: { zh: '查看等待中的事件', en: 'List pending event waits' },
  close_wait: { zh: '关闭事件等待', en: 'Close event wait' },
  watcher_list: { zh: '查看目录监听', en: 'List workspace watchers' },
  watcher_create: { zh: '创建目录监听', en: 'Create workspace watcher' },
  watcher_set_enabled: { zh: '切换目录监听开关', en: 'Toggle workspace watcher' },
  webhook_list: { zh: '查看入站 Webhook', en: 'List inbound webhooks' },
  webhook_create: { zh: '创建入站 Webhook', en: 'Create inbound webhook' },
  webhook_set_enabled: { zh: '切换入站 Webhook 开关', en: 'Toggle inbound webhook' },

  // Vault & MCP
  vault_list: { zh: '查看保险箱凭据', en: 'List Vault credentials' },
  request_secret_handoff: { zh: '请求保存凭据', en: 'Request Vault secret' },
  request_mcp_setup: { zh: '配置应用服务', en: 'Set up MCP server' },

  // Skills
  read_skill: { zh: '读取技能说明', en: 'Read skill' },
  read_skill_file: { zh: '读取技能文件', en: 'Read skill file' },
  create_skill: { zh: '创建技能', en: 'Create skill' },
  update_skill: { zh: '更新技能', en: 'Update skill' },
  bind_skill: { zh: '绑定技能', en: 'Bind skill' },
  propose_skill_learning: { zh: '提炼技能经验', en: 'Propose skill learning' },
  search_skill_registry: { zh: '搜索技能仓库', en: 'Search skill registry' },
  install_skill: { zh: '安装技能', en: 'Install remote skill' },

  // Memory & session history
  memory_search: { zh: '检索助手记忆', en: 'Search BOT memories' },
  memory_list: { zh: '查看助手记忆', en: 'List BOT memories' },
  propose_memory: { zh: '记录助手记忆', en: 'Propose BOT memory' },
  forget_memory: { zh: '遗忘助手记忆', en: 'Forget BOT memory' },
  memory_save: { zh: '保存记忆', en: 'Save memory' },
  memory_delete: { zh: '删除记忆', en: 'Delete memory' },
  session_history_search: { zh: '搜索历史对话', en: 'Search past conversations' },
  session_history_read: { zh: '读取历史对话', en: 'Read past conversation' },
  session_start_new: { zh: '开启新会话', en: 'Start new conversation' },
  session_manage: { zh: '管理会话', en: 'Manage conversation' },

  // Computer Use
  capture_screen: { zh: '截取桌面画面', en: 'Capture screen' },
  cua_screenshot: { zh: '截取桌面画面', en: 'Capture screen' },
  cua_click: { zh: '点击桌面元素', en: 'Click desktop element' },
  cua_type: { zh: '输入桌面文本', en: 'Type on desktop' },
  cua_hotkey: { zh: '触发快捷键', en: 'Press hotkey' },
  cua_scroll: { zh: '滚动桌面视图', en: 'Scroll desktop view' },
  cua_windows: { zh: '查看桌面窗口', en: 'List windows' },
};

const STATIC_EN_LABEL_TO_TOOL: Record<string, string> = Object.fromEntries(
  Object.entries(BUILTIN_TOOL_LABELS).map(([toolName, labels]) => [labels.en.toLowerCase(), toolName]),
);

const STEP_ERROR_LABELS: Record<string, { zh: string; en: string }> = {
  INVALID_FIELD: { zh: '参数格式无效', en: 'Invalid parameter' },
  MISSING_SCHEDULE_INSTRUCTION: { zh: '缺少定时任务执行说明', en: 'Missing schedule instruction' },
  INVALID_SCHEDULE_TIME: { zh: '定时任务时间格式无效', en: 'Invalid schedule time' },
  SCHEDULE_NOT_FOUND: { zh: '未找到对应定时任务', en: 'Schedule not found' },
  SCHEDULE_LIMIT_REACHED: { zh: '定时任务数量已达上限', en: 'Schedule limit reached' },
  FLOW_INPUT_REQUIRED: { zh: '缺少必填流程输入', en: 'Missing required flow input' },
  INVALID_FLOW_INPUT: { zh: '流程输入参数无效', en: 'Invalid flow input' },
  MCP_INVALID_TOOL_INPUT: { zh: '应用工具参数不合法', en: 'Invalid app tool input' },
  TOOL_APPROVAL_DENIED: { zh: '已拒绝授权', en: 'Approval declined' },
  TOOL_PERMISSION_REQUIRED: { zh: '需要权限确认', en: 'Permission required' },
  RESOURCE_OUT_OF_SCOPE: { zh: '路径超出允许范围', en: 'Path outside allowed scope' },
  SENSITIVE_PATH_BLOCKED: { zh: '已拦截受保护敏感路径', en: 'Protected path blocked' },
  WORKSPACE_NOT_BOUND: { zh: '当前未绑定工作区目录', en: 'Workspace not bound' },
  EDIT_TARGET_NOT_FOUND: { zh: '未找到待替换目标文本', en: 'Target text not found' },
  INVALID_DIRECTORY: { zh: '目录无效或不存在', en: 'Invalid directory' },
  OBJECT_CALL_CYCLE: { zh: '已拦截循环委派调用', en: 'Circular delegation blocked' },
  OBJECT_CALL_DEPTH: { zh: '超出最大嵌套调用深度', en: 'Maximum call depth exceeded' },
  SUBAGENT_TOOL_FORBIDDEN: { zh: '该工具超出子代理权限边界', en: 'Tool not permitted for this subagent' },
  SUBAGENT_NESTING_FORBIDDEN: { zh: '子代理不可继续嵌套派生子代理', en: 'Nested subagents are not allowed' },
  SUBAGENT_LIMIT_EXCEEDED: { zh: '已达当前对话子代理并发上限', en: 'Concurrent subagent limit reached' },
  SUBAGENT_STEP_LIMIT_EXCEEDED: { zh: '子代理已达最大步数上限', en: 'Subagent step budget exceeded' },
  SUBAGENT_TIMEOUT: { zh: '子代理执行超时', en: 'Subagent timed out' },
  SUBAGENT_TARGET_UNAVAILABLE: {
    zh: '指定的子代理引擎或模型当前不可用',
    en: 'Requested subagent harness or model is unavailable',
  },
  SUBAGENT_TARGET_QUOTA_RESERVED: {
    zh: '指定的子代理模型已触及配额保留水位',
    en: 'Requested subagent model is below its quota reserve floor',
  },
  PRIMARY_WORKTREE_DIRTY: {
    zh: '主工作区存在未提交改动并与待合并文件冲突，请先提交或暂存后再合并',
    en: 'Primary workspace has uncommitted changes colliding with files in this branch',
  },
  WORKTREE_MERGE_CONFLICT: {
    zh: '隔离分支与当前分支存在合并冲突',
    en: 'Isolated branch conflicts with the current branch',
  },
  WORKTREE_UNMERGED_PROTECTED: {
    zh: '该隔离分支仍有未合并改动，需明确确认放弃后方可删除',
    en: 'Unmerged worktree changes are protected and require explicit discard confirmation',
  },
  WORKTREE_INVALID_STATE: {
    zh: '当前隔离分支状态不允许执行此操作',
    en: 'Worktree state does not allow this action',
  },
  WORKTREE_NOT_FOUND: {
    zh: '未找到对应的隔离工作树记录',
    en: 'Isolated worktree record not found',
  },
  WORKTREE_SAVEPOINT_FAILED: {
    zh: '合并前创建 Git Savepoint 失败，已中止合并以保护主分支',
    en: 'Failed to create pre-merge Git savepoint; merge aborted to protect current branch',
  },
  TOOL_EXECUTION_FAILED: { zh: '工具执行失败', en: 'Tool execution failed' },
  TOOL_NOT_FOUND: { zh: '未找到指定工具', en: 'Tool not found' },
  TOOL_TIMEOUT: { zh: '工具执行超时', en: 'Tool timed out' },
  TIMEOUT: { zh: '执行超时', en: 'Timed out' },
  PROVIDER_FAILED: { zh: '模型服务暂时不可用', en: 'Model provider failed' },
  RATE_LIMITED: { zh: '请求过于频繁，请稍后重试', en: 'Rate limited' },
  NETWORK_ERROR: { zh: '网络连接失败', en: 'Network error' },
  READ_ONLY_BLOCKED: { zh: '只读模式下禁止写操作', en: 'Write blocked in read-only mode' },
};

const FIELD_DETAIL_LABELS: Record<string, { zh: string; en: string }> = {
  instruction: { zh: '执行说明', en: 'instruction' },
  time: { zh: '执行时间', en: 'time' },
  frequency: { zh: '重复频率', en: 'frequency' },
  name: { zh: '名称', en: 'name' },
  path: { zh: '文件路径', en: 'path' },
  url: { zh: '链接地址', en: 'URL' },
  query: { zh: '查询内容', en: 'query' },
  botId: { zh: '目标助手', en: 'target assistant' },
  targetBotId: { zh: '目标助手', en: 'target assistant' },
  flowId: { zh: '目标流程', en: 'target flow' },
  command: { zh: '命令', en: 'command' },
  content: { zh: '内容', en: 'content' },
};

function isZh(locale: SupportedLocale): boolean {
  return locale === 'zh-CN';
}

function titleCaseWords(raw: string): string {
  return raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Extracts a target suffix (file name, host, title, or HTTP method + host) from
 * `step-labels.ts` formatted strings, including non-colon patterns like `Read notes.md`
 * or `GET api.github.com`.
 */
function extractStepTargetSuffix(rawName: string | undefined, rawLabel: string): string {
  if (!rawLabel) return '';
  const colonIdx = rawLabel.indexOf(': ');
  if (colonIdx > 0) {
    return rawLabel.slice(colonIdx + 2).trim();
  }

  if (rawName === 'read_file' || rawName === 'web_fetch' || (!rawName && /^Read\s+\S+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Read\s+(.+)$/u);
    const target = match?.[1]?.trim();
    if (target && target !== 'file' && target !== 'webpage' && target !== 'browser page text') return target;
  }
  if (rawName === 'write_file' || (!rawName && /^Write\s+\S+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Write\s+(.+)$/u);
    const target = match?.[1]?.trim();
    if (target && target !== 'file') return target;
  }
  if (rawName === 'edit_file' || (!rawName && /^Edit\s+\S+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Edit\s+(.+)$/u);
    const target = match?.[1]?.trim();
    if (target && target !== 'file') return target;
  }
  if (rawName === 'attach_file' || (!rawName && /^Attach\s+\S+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Attach\s+(.+)$/u);
    const target = match?.[1]?.trim();
    if (target && target !== 'file') return target;
  }
  if (
    rawName === 'browser_open' ||
    rawName === 'browser_navigate' ||
    (!rawName && /^Open\s+.+\s+in browser$/u.test(rawLabel))
  ) {
    const match = rawLabel.match(/^Open\s+(.+)\s+in browser$/u);
    const target = match?.[1]?.trim();
    if (target && target !== 'page') return target;
  }
  if (rawName === 'http_request' || (!rawName && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+/u.test(rawLabel))) {
    const match = rawLabel.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/u);
    if (match?.[1] && match[2]) return `${match[1]} ${match[2].trim()}`;
  }
  if (rawName === 'render_html_preview' || (!rawName && /^Preview\s+.+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Preview\s+(.+)$/u);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  if (rawName === 'install_skill' || (!rawName && /^Install skill\s+.+/u.test(rawLabel))) {
    const match = rawLabel.match(/^Install skill\s+(.+)$/u);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  if (rawName === 'browser_act') {
    const match = rawLabel.match(/^Browser\s+(.+)$/u);
    if (match?.[1]?.trim() && match[1].trim() !== 'act') return match[1].trim();
  }
  return '';
}

function inferToolNameFromEnglishLabel(rawLabel: string): string | undefined {
  if (!rawLabel) return undefined;
  const exact = STATIC_EN_LABEL_TO_TOOL[rawLabel.toLowerCase()];
  if (exact) return exact;
  if (rawLabel === 'Pause schedule' || rawLabel === 'Resume schedule') return 'schedule_set_enabled';
  if (rawLabel === 'Unbind skill') return 'bind_skill';
  if (/^Search web:\s+/u.test(rawLabel)) return 'web_search';
  if (/^Create BOT:\s+/u.test(rawLabel)) return 'create_bot';
  if (/^Search skills:\s+/u.test(rawLabel)) return 'search_skill_registry';
  if (/^Create skill:\s+/u.test(rawLabel)) return 'create_skill';
  if (/^Create schedule:\s+/u.test(rawLabel)) return 'schedule_create';
  if (/^Update setting:\s+/u.test(rawLabel)) return 'app_settings_update';
  if (/^Reset setting:\s+/u.test(rawLabel)) return 'app_settings_reset';
  if (/^Card:\s+/u.test(rawLabel)) return 'render_interactive_card';
  if (/^Read\s+.+/u.test(rawLabel) && rawLabel !== 'Read browser page text') return 'read_file';
  if (/^Write\s+.+/u.test(rawLabel)) return 'write_file';
  if (/^Edit\s+.+/u.test(rawLabel)) return 'edit_file';
  if (/^Attach\s+.+/u.test(rawLabel)) return 'attach_file';
  if (/^Open\s+.+\s+in browser$/u.test(rawLabel)) return 'browser_open';
  if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+/u.test(rawLabel)) return 'http_request';
  if (/^Preview\s+.+/u.test(rawLabel)) return 'render_html_preview';
  if (/^Install skill\s+.+/u.test(rawLabel)) return 'install_skill';
  return undefined;
}

function formatMcpPrefixedToolName(trimmed: string): string {
  const parts = trimmed.slice(5).split('__').filter(Boolean);
  if (parts.length >= 2) {
    const server = parts[0]!.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const action = titleCaseWords(parts.slice(1).join(' '));
    return `${server} · ${action}`;
  }
  return titleCaseWords(trimmed.slice(5));
}

/**
 * Looks up a localized display label strictly for known built-in tools or
 * structured `mcp__<server>__<tool>` identifiers (returning `undefined` for
 * unknown/raw or opaque hashed identifiers so callers can distinguish
 * human-readable tool labels from raw tool names).
 */
export function lookupBuiltinToolLabel(rawName: string | undefined, locale: SupportedLocale): string | undefined {
  const trimmed = rawName?.trim();
  if (!trimmed) return undefined;
  const exact = BUILTIN_TOOL_LABELS[trimmed];
  if (exact) return isZh(locale) ? exact.zh : exact.en;
  if (trimmed.startsWith('browser_')) {
    return isZh(locale) ? '操作内置浏览器' : `Browser · ${titleCaseWords(trimmed.slice('browser_'.length))}`;
  }
  if (trimmed.startsWith('cua_')) {
    return isZh(locale) ? '操作桌面界面' : `Desktop · ${titleCaseWords(trimmed.slice('cua_'.length))}`;
  }
  if (trimmed.startsWith('mcp__')) {
    return formatMcpPrefixedToolName(trimmed);
  }
  return undefined;
}

/**
 * Formats a raw tool identifier (built-in snake_case or `mcp__server__tool`) into a
 * human-readable, locale-aware phrase suitable for sidebars, step rails, and timelines.
 */
export function formatSemanticToolName(rawName: string | undefined, locale: SupportedLocale): string {
  const trimmed = rawName?.trim();
  if (!trimmed) return '';
  const known = lookupBuiltinToolLabel(trimmed, locale);
  if (known) return known;
  return titleCaseWords(trimmed);
}

const WRITE_PREPARING_TOOLS = new Set([
  'write_file',
  'write',
  'create_file',
  'write_workspace_file',
  'project_write_file',
  'notebookedit',
]);
const EDIT_PREPARING_TOOLS = new Set([
  'edit_file',
  'edit',
  'multiedit',
  'patch_file',
  'apply_patch',
  'replace_file_content',
]);

/**
 * Formats an ephemeral `tool_preparing` live status line (e.g. "Writing report.md…"
 * or "Preparing Run Shell…") while a slow streaming tool call is still generating arguments.
 */
export function formatToolPreparingLabel(
  preparing: { toolName?: string; targetPath?: string } | null | undefined,
  locale: SupportedLocale,
): string {
  if (!preparing) return '';
  const zh = isZh(locale);
  const rawName = preparing.toolName?.trim() ?? '';
  const normalized = rawName.replace(/^mcp__tidehand__/u, '').toLowerCase();
  const target = preparing.targetPath?.trim();

  if (WRITE_PREPARING_TOOLS.has(normalized)) {
    if (target) return zh ? `正在编写 ${target}…` : `Writing ${target}…`;
    return zh ? '正在编写文件…' : 'Writing file…';
  }
  if (EDIT_PREPARING_TOOLS.has(normalized)) {
    if (target) return zh ? `正在编辑 ${target}…` : `Editing ${target}…`;
    return zh ? '正在编辑文件…' : 'Editing file…';
  }
  if (normalized.startsWith('docs_')) {
    if (target) return zh ? `正在准备文档 ${target}…` : `Preparing document ${target}…`;
    return zh ? '正在准备文档…' : 'Preparing document…';
  }
  const semantic = formatSemanticToolName(rawName.replace(/^mcp__tidehand__/u, ''), locale);
  if (semantic) {
    if (target) return zh ? `正在准备 ${semantic}：${target}…` : `Preparing ${semantic}: ${target}…`;
    return zh ? `正在准备 ${semantic}…` : `Preparing ${semantic}…`;
  }
  return zh ? '正在准备操作…' : 'Preparing action…';
}

/**
 * Formats a RunStep for display using its semantic localized name while preserving any
 * meaningful target suffix (such as a schedule title, file name, or hostname).
 */
export function formatSemanticStepLabel(
  step: { name?: string; label?: string; title?: string },
  locale: SupportedLocale,
): string {
  const rawName = step.name?.trim();
  const rawLabel = (step.label ?? step.title)?.trim() ?? '';
  const zh = isZh(locale);

  // Special two-way toggle labels whose exact English polarity matters.
  if (zh && rawLabel === 'Pause schedule') return '暂停定时任务';
  if (zh && rawLabel === 'Resume schedule') return '恢复定时任务';
  if (zh && rawLabel === 'Unbind skill') return '解绑技能';

  const resolvedName = rawName && BUILTIN_TOOL_LABELS[rawName] ? rawName : inferToolNameFromEnglishLabel(rawLabel);

  if (resolvedName && BUILTIN_TOOL_LABELS[resolvedName]) {
    if (!zh && rawLabel && rawLabel !== resolvedName && !/^[a-z][a-z0-9_]+$/u.test(rawLabel)) {
      return rawLabel;
    }
    const base = zh ? BUILTIN_TOOL_LABELS[resolvedName]!.zh : BUILTIN_TOOL_LABELS[resolvedName]!.en;
    const suffix = extractStepTargetSuffix(resolvedName, rawLabel);
    if (suffix) {
      return zh ? `${base}：${suffix}` : `${base}: ${suffix}`;
    }
    return base;
  }

  if (rawName && (rawName.startsWith('mcp__') || rawName.startsWith('browser_') || rawName.startsWith('cua_'))) {
    if (rawLabel && !rawLabel.includes('__') && rawLabel !== rawName) {
      return rawLabel;
    }
    return formatSemanticToolName(rawName, locale);
  }

  if (rawLabel) {
    // Handle persisted legacy labels that equal raw snake_case tool names.
    if (/^[a-z][a-z0-9_]+$/u.test(rawLabel)) {
      return formatSemanticToolName(rawLabel, locale);
    }
    return rawLabel;
  }
  return formatSemanticToolName(rawName, locale);
}

/**
 * Formats a tool step error code and optional parameter detail into natural localized text.
 */
export function formatSemanticStepError(
  error: string | undefined,
  errorDetail: string | undefined,
  locale: SupportedLocale,
): string {
  if (!error) return '';
  const trimmedError = error.trim();
  const mapped = STEP_ERROR_LABELS[trimmedError];
  let label: string;
  if (mapped) {
    label = isZh(locale) ? mapped.zh : mapped.en;
  } else if (/^[A-Z][A-Z0-9_]{2,}$/u.test(trimmedError)) {
    const words = trimmedError.toLowerCase().replace(/_/g, ' ');
    label = words.charAt(0).toUpperCase() + words.slice(1);
  } else {
    label = trimmedError;
  }

  const trimmedDetail = errorDetail?.trim();
  if (!trimmedDetail) return label;
  const fieldMapped = FIELD_DETAIL_LABELS[trimmedDetail];
  const formattedDetail = fieldMapped ? (isZh(locale) ? fieldMapped.zh : fieldMapped.en) : trimmedDetail;
  return `${label} · ${formattedDetail}`;
}

const LEGACY_BUDGET_RE =
  /^Initiative wakeups for today paused after reaching the daily token budget \(([^/]+?)\s*\/\s*([^)]+?)\s*tokens\)\./i;
const LEGACY_THROTTLE_RE =
  /^You dismissed "([^"]+)" (\d+) times in a row, so I reduced its check rhythm \(([^)]+)\)\./i;
const LEGACY_PAUSE_RE = /^You dismissed "([^"]+)" (\d+) times in a row, so I paused "([^"]+)"\./i;
const LEGACY_BRIEFING_HEADER_RE = /^\*\*Briefing · (\d+) updates collected while you were away\*\*/i;

/**
 * Renders structured `systemNotice` payloads in the active UI locale and transparently
 * localizes legacy persisted English proactive notices when viewed in Chinese.
 */
export function formatLocalizedSystemNotice(
  text: string,
  systemNotice: SystemNoticePayload | undefined,
  locale: SupportedLocale,
): string {
  const zh = isZh(locale);
  if (systemNotice) {
    const p = systemNotice.params ?? {};
    switch (systemNotice.code) {
      case 'INITIATIVE_DAILY_BUDGET_PAUSED': {
        const used = String(p.usedTokens ?? '');
        const budget = String(p.budget ?? '');
        return zh
          ? `今日主动留心已达到每日 Token 预算上限（${used} / ${budget} tokens），今日将暂停自动唤醒。你的手动对话不受影响，明日自动恢复。`
          : `Initiative wakeups for today paused after reaching the daily token budget (${used} / ${budget} tokens). Manual conversations remain unaffected and wakeups resume tomorrow.`;
      }
      case 'PROACTIVE_CADENCE_REDUCED': {
        const source = String(p.sourceLabel ?? '');
        const detail = String(p.detail ?? (zh ? '更低频率' : 'slower rhythm'));
        const streak = String(p.streak ?? '3');
        return zh
          ? `你已连续忽略「${source}」${streak} 次，已自动降低其检查频率（${detail}）。随时可在自动化设置中调整。`
          : `You dismissed "${source}" ${streak} times in a row, so its check rhythm was reduced (${detail}). You can adjust it anytime in Automation.`;
      }
      case 'PROACTIVE_SOURCE_PAUSED': {
        const source = String(p.sourceLabel ?? '');
        const streak = String(p.streak ?? '3');
        return zh
          ? `你已连续忽略「${source}」${streak} 次，已自动暂停该提醒。随时可在自动化设置中重新开启。`
          : `You dismissed "${source}" ${streak} times in a row, so it has been paused. Re-enable anytime in Automation.`;
      }
      case 'PROACTIVE_BRIEFING': {
        const count = String(p.count ?? '');
        if (zh && count) {
          return text.replace(LEGACY_BRIEFING_HEADER_RE, `**简报 · 你离开期间汇总了 ${count} 条更新**`);
        }
        return text;
      }
      default:
        break;
    }
  }

  if (!zh || !text) return text;

  const budgetMatch = text.match(LEGACY_BUDGET_RE);
  if (budgetMatch) {
    return `今日主动留心已达到每日 Token 预算上限（${budgetMatch[1]!.trim()} / ${budgetMatch[2]!.trim()} tokens），今日将暂停自动唤醒。你的手动对话不受影响，明日自动恢复。`;
  }
  const throttleMatch = text.match(LEGACY_THROTTLE_RE);
  if (throttleMatch) {
    return `你已连续忽略「${throttleMatch[1]}」${throttleMatch[2]} 次，已自动降低其检查频率（${throttleMatch[3]}）。随时可在自动化设置中调整。`;
  }
  const pauseMatch = text.match(LEGACY_PAUSE_RE);
  if (pauseMatch) {
    return `你已连续忽略「${pauseMatch[1]}」${pauseMatch[2]} 次，已自动暂停该提醒。随时可在自动化设置中重新开启。`;
  }
  const briefingMatch = text.match(LEGACY_BRIEFING_HEADER_RE);
  if (briefingMatch) {
    return text.replace(LEGACY_BRIEFING_HEADER_RE, `**简报 · 你离开期间汇总了 ${briefingMatch[1]} 条更新**`);
  }
  return text;
}

/**
 * Formats the Proactive Feedback card heading without bilingual or redundant duplication
 * (e.g. prevents `主动留心 · Initiative` and `Initiative · Initiative`).
 */
export function formatProactiveSourceHeading(
  eyebrow: string,
  sourceKind: string,
  sourceLabel: string,
  locale: SupportedLocale,
): string {
  const cleanEyebrow = eyebrow.trim();
  const cleanLabel = sourceLabel.trim();
  if (!cleanLabel) return cleanEyebrow;
  const lowerLabel = cleanLabel.toLowerCase();
  if (
    sourceKind === 'heartbeat' ||
    lowerLabel === 'initiative' ||
    cleanLabel === cleanEyebrow ||
    cleanLabel === '主动留心'
  ) {
    return cleanEyebrow;
  }
  const briefingCount = cleanLabel.match(/^Briefing\s*\((\d+)\)$/i);
  if (sourceKind === 'briefing' && briefingCount) {
    return isZh(locale)
      ? `${cleanEyebrow} · 简报（${briefingCount[1]} 条）`
      : `${cleanEyebrow} · Briefing (${briefingCount[1]})`;
  }
  return `${cleanEyebrow} · ${cleanLabel}`;
}

/**
 * Extracts a concise single-line snippet from live streaming reasoning text (or active tool step)
 * for inline collapsed ticker display across Desktop and Mobile.
 */
export function extractLatestThinkingSnippet(reasoning: string | undefined, activeStepLabel?: string): string {
  const stepText = activeStepLabel?.trim();
  if (stepText) return stepText;
  const raw = reasoning?.trim();
  if (!raw) return '';

  const lines = raw
    .split(/\r?\n+/)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*+•]|\d+[.)]|#+|>+)\s*/, '')
        .replace(/\*\*|__|~~|`/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line.length >= 2);

  if (lines.length === 0) return '';
  let candidate = lines[lines.length - 1]!;
  // If the last line is very long, prefer its latest sentence clause for crisp single-line scrolling.
  if (candidate.length > 96) {
    const clauses = candidate
      .split(/(?<=[。！？.!?;；])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);
    if (clauses.length > 0) {
      candidate = clauses[clauses.length - 1]!;
    }
  }
  return candidate.length > 140 ? `${candidate.slice(0, 139).trimEnd()}…` : candidate;
}
