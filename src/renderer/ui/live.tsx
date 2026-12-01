import { createSignal, For, Show, type ParentProps } from 'solid-js';
import type { Data, RunErrorDetail } from '../../shared/host';
import { createHostAction, HostFailure, invoke } from '../app/host';
import { href } from '../app/navigation';
import { usePreferences } from '../i18n/preferences';
import { Action } from './components';
import './live.css';

function extractErrorDetail(error: unknown, explicit?: RunErrorDetail | Data): RunErrorDetail | undefined {
  const raw = explicit ?? (error instanceof HostFailure ? error.details : undefined);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const reason = typeof record.reason === 'string' ? record.reason : undefined;
  const candidates = Array.isArray(record.candidates)
    ? record.candidates.flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const entry = item as Record<string, unknown>;
        return [
          {
            connectionName: typeof entry.connectionName === 'string' ? entry.connectionName : undefined,
            modelId: typeof entry.modelId === 'string' ? entry.modelId : undefined,
            reason: typeof entry.reason === 'string' ? entry.reason : undefined,
          },
        ];
      })
    : undefined;
  return reason || candidates?.length ? { reason, candidates } : undefined;
}

export function ErrorNotice(props: {
  error?: unknown;
  detail?: RunErrorDetail | Data;
  onRetry?: () => void;
  showCode?: boolean;
}) {
  const { tr } = usePreferences();
  const errorCode = () =>
    props.error instanceof HostFailure ? props.error.code : typeof props.error === 'string' ? props.error : '';
  const errorDetails = () => (props.error instanceof HostFailure ? props.error.details : undefined);
  const resolvedDetail = () => extractErrorDetail(props.error, props.detail);
  const candidateReason = () => {
    const detail = resolvedDetail();
    return detail?.reason ?? detail?.candidates?.find((item) => item.reason)?.reason;
  };
  const affectedModelSummary = () => {
    const first = resolvedDetail()?.candidates?.[0];
    if (!first) return '';
    return [first.modelId, first.connectionName].filter(Boolean).join(' · ');
  };
  function noCandidateMessage(): string {
    const target = affectedModelSummary();
    const prefix = target
      ? tr(`Selected model (${target}) `, `当前模型（${target}）`)
      : tr('The selected model ', '当前所选模型');
    switch (candidateReason()) {
      case 'MODEL_TOOLS_UNVERIFIED':
        return tr(
          `${prefix}has not been verified for controlled tool calling yet. Run a tool test in Models & Providers or switch to a tool-capable model.`,
          `${prefix}尚未通过受控工具校验，无法执行本轮必需的工具步骤。请在「模型与供应商」中测试工具能力，或切换支持工具的模型。`,
        );
      case 'MODEL_AUTH_REQUIRED':
      case 'MODEL_AUTH_FAILED':
      case 'MODEL_ACCOUNT_CHANGED':
        return tr(
          `${prefix}needs sign-in or updated credentials. Reconnect or check credentials in Models & Providers.`,
          `${prefix}登录状态已失效或凭据未通过验证，请在「模型与供应商」中重新登录或检查 API Key。`,
        );
      case 'MODEL_CONNECTION_DISABLED':
      case 'MODEL_DISABLED':
        return tr(
          `${prefix}or its provider connection is currently disabled. Re-enable it in Models & Providers or choose another model.`,
          `${prefix}或所属供应商连接已停用，请在「模型与供应商」中重新启用，或切换其他可用模型。`,
        );
      case 'MODEL_QUOTA_EXHAUSTED':
        return tr(
          `${prefix}has exhausted its available quota. Wait for the quota window to reset or switch to another source.`,
          `${prefix}可用额度已用完，请等待额度重置或切换其他模型来源。`,
        );
      case 'MODEL_CREDITS_DISABLED':
        return tr(
          `${prefix}ran out of included quota and paid credits are turned off. Enable paid credits in Models & Providers or switch models.`,
          `${prefix}套餐额度已用完且未开启付费额度，请在「模型与供应商」中开启付费额度或切换其他模型。`,
        );
      case 'MODEL_ACCOUNT_PAUSED':
        return tr(
          `${prefix}is paused for new tasks. Resume this account in Models & Providers or choose another model.`,
          `${prefix}所属订阅账号已暂停接收新任务，请在「模型与供应商」中恢复或切换其他模型。`,
        );
      case 'MODEL_CONCURRENCY_LIMIT':
        return tr(
          `${prefix}has reached its concurrent run limit. Retry shortly or increase the limit in Models & Providers.`,
          `${prefix}已达到并发上限，请稍后重试或在「模型与供应商」中调高并发上限。`,
        );
      case 'MODEL_UNVERIFIED':
        return tr(
          `${prefix}has not passed connection verification yet. Test it in Models & Providers or switch to a verified model.`,
          `${prefix}尚未完成连接测试，请在「模型与供应商」中点击测试，或切换已验证可用的模型。`,
        );
      case 'MODEL_NOT_FOUND':
      case 'MODEL_CONNECTION_MISSING':
        return tr(
          `${prefix}is no longer available in the provider catalog or its connection was removed. Choose another model in Settings.`,
          `${prefix}已不在供应商目录中或对应连接已移除，请在设置中重新选择可用模型。`,
        );
      case 'MODEL_EFFORT_UNAVAILABLE':
      case 'MODEL_FAST_UNAVAILABLE':
        return tr(
          `${prefix}does not support the selected reasoning effort or fast tier. Adjust the tier and try again.`,
          `${prefix}不支持当前所选的推理强度或极速档位，请调整档位后重试。`,
        );
      default:
        return tr(
          'No eligible model candidate is available for this run. Check your provider connections and model selection in Models & Providers.',
          '当前没有可调度的可用模型（可能尚未配置、已停用或认证失效）。请前往「模型与供应商」检查连接状态并重新选择模型。',
        );
    }
  }
  function message() {
    const details = errorDetails();
    const httpStatus = typeof details?.status === 'number' ? details.status : undefined;
    const toolName = typeof details?.toolName === 'string' ? details.toolName : undefined;
    switch (errorCode()) {
      case 'MODEL_VERSION_CONFLICT':
      case 'VERSION_CONFLICT':
        return tr('This item changed. Reload it and try again.', '该项目已变更。请刷新后重试。');
      case 'FLOW_INPUT_REQUIRED':
      case 'INVALID_FLOW_INPUT':
      case 'INVALID_FIELD':
      case 'INVALID_INPUT':
        return tr('Check the input and try again.', '请检查输入后重试。');
      case 'MODEL_CREDENTIAL_UNAVAILABLE':
        return tr('Check the credentials in model settings.', '请在模型设置中检查凭据。');
      case 'MODEL_LOCAL_ACCOUNT_MISSING':
        return tr(
          'No local CLI account was found. Sign in below to continue.',
          '未找到本机已登录的 CLI 账号，请改用浏览器登录订阅账号。',
        );
      case 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE':
      case 'MODEL_ACCOUNT_CHANGED':
        return tr(
          'Sign in to the original local account, or connect a new account in TideHand.',
          '请在原 CLI 登录原账号，或在搭把手中登录独立账号。',
        );
      case 'MODEL_AUTH_FAILED':
        return tr(
          'The provider rejected this credential. Check the API key or sign in again.',
          '供应商拒绝了凭据。请检查 API Key 或重新登录。',
        );
      case 'INVALID_MODEL_DESTINATION':
        return tr(
          'Check the address. Use HTTPS or a local service address.',
          '请检查地址。请使用 HTTPS 或本机服务地址。',
        );
      case 'MODEL_NOT_FOUND':
        return tr(
          'The service did not return this model or a model directory. Check the address or enter the model ID.',
          '服务未返回该模型或目录。请检查地址，或手动添加模型 ID。',
        );
      case 'MODEL_PROTOCOL_UNAVAILABLE':
        return tr('This model requires an API format TideHand does not support.', '该模型要求的接口格式暂不可用。');
      case 'MODEL_ENDPOINT_FAILED':
        return tr(
          'Could not reach the model service. Check the address and try again.',
          '无法连接模型服务。请检查地址后重试。',
        );
      case 'MODEL_AUTH_REQUIRED':
      case 'CREDENTIAL_REQUIRED':
      case 'KEYCHAIN_UNAVAILABLE':
        return tr('Check the credentials in model settings.', '请在模型设置中检查凭据。');
      case 'MODEL_QUOTA_EXHAUSTED':
        return tr(
          'The selected sources are out of quota. Try again after the next reset.',
          '可用来源的额度均已用完，请在额度重置后重试。',
        );
      case 'MODEL_RATE_LIMITED':
        return tr(
          'This source hit a rate limit. Retry later or switch to another source.',
          '该来源已触发限流，请稍后重试或切换其他来源。',
        );
      case 'MODEL_OPENCODE_FREE_LIMIT':
        return tr(
          'OpenCode Zen free usage limit reached. Wait for reset, add an OpenCode API key in Models & Providers, or switch to another provider.',
          'OpenCode Zen 免费额度已达上限。请等待重置、在「模型与供应商」中填入 OpenCode API Key 升级，或切换其他供应商。',
        );
      case 'MODEL_OPENCODE_REGION_UNAVAILABLE':
        return tr(
          'This OpenCode free model is not available in your region. Choose another model or provider.',
          '当前 OpenCode 免费模型在所在地区不可用，请切换其他模型或供应商。',
        );
      case 'MODEL_ROUTE_WINDOW_CYCLE':
        return tr('The time rules form a loop or exceed eight levels.', '时段规则形成了循环，或超过八层。');
      case 'MODEL_ROUTE_WINDOW_INVALID':
        return tr('Check the start time, end time, and destination route.', '请检查开始时间、结束时间和目标路由。');
      case 'MODEL_ROUTE_WEIGHT_INVALID':
        return tr('Weights must be integers from 1 to 1000.', '权重必须为 1 到 1000 的整数。');
      case 'MODEL_CONNECTION_DISABLED':
      case 'MODEL_DISABLED':
        return tr('This source is disabled. Enable it in settings to use it.', '该来源已停用，在设置里启用后可使用。');
      case 'MODEL_ROUTE_UNAVAILABLE':
        return tr(
          'This route is paused or removed. Choose a route in settings.',
          '这条路由已停用或移除，请在设置里重选。',
        );
      case 'MODEL_SOURCE_INCOMPATIBLE':
        return tr('No compatible model is available for this use.', '这个用途没有兼容的模型。');
      case 'MODEL_CREDITS_DISABLED':
        return tr(
          'Enable paid credits for this account or wait for included quota to reset.',
          '请在账号设置里允许使用付费额度，或等待套餐额度重置。',
        );
      case 'MODEL_EFFORT_UNAVAILABLE':
        return tr('Choose a reasoning effort supported by this model.', '请选择这个模型支持的推理强度。');
      case 'MODEL_CONCURRENCY_LIMIT':
        return tr('This source has reached its concurrent run limit.', '该来源已达到并发上限。');
      case 'MODEL_ACCOUNT_PAUSED':
        return tr('This subscription account is paused for new tasks.', '该订阅账号已暂停接收新任务。');
      case 'MODEL_OAUTH_PORT_OCCUPIED':
        return tr(
          'The local OAuth callback port (56121) is in use. Close conflicting apps and retry.',
          '本机 OAuth 回调端口（56121）被占用，请关闭占用进程后重试。',
        );
      case 'MODEL_OAUTH_EXPIRED':
        return tr(
          'The sign-in code expired. Start sign-in again to get a new code.',
          '登录验证码已过期，请重新发起登录获取新验证码。',
        );
      case 'MODEL_LOGIN_CANCELLED':
        return tr('Sign-in was cancelled.', '已取消登录。');
      case 'MODEL_PERMISSION_GATE_UNSUPPORTED':
        return tr(
          'This ACP plugin engine does not support per-turn permission gating.',
          '该 ACP 插件引擎未声明每轮权限闸能力，已拒绝执行。',
        );
      case 'MODEL_ACP_PROTOCOL_UNSUPPORTED':
        return tr('Only standalone local ACP engines are supported.', '仅支持单机本地 ACP 协议引擎。');
      case 'MODEL_TOOLS_UNVERIFIED':
        return tr(
          'Tool calling is not verified or declared for this model/engine.',
          '该模型或引擎尚未声明或通过受控工具校验。',
        );
      case 'RUN_NEEDS_VERIFICATION':
        return tr(
          'The previous run outcome is uncertain. Verify it before retrying with another source.',
          '上次运行结果待核实，为防重复执行，不支持直接切换重试。',
        );
      case 'MODEL_HANDOFF_REQUIRED':
        return tr('Using this source requires approval for this run.', '本次运行需要确认交接后才能使用该来源。');
      case 'MODEL_CONFIRM_CREDENTIALS':
        return tr(
          'Enter credentials for the new endpoint, or clear the stored credentials.',
          '请为新端点填写凭据，或清除已存凭据。',
        );
      case 'MODEL_IMPORT_INVALID':
        return tr(
          'Choose a valid JSON provider configuration up to 4 MiB.',
          '请选择有效的供应商 JSON 配置，最大 4 MiB。',
        );
      case 'MODEL_IMPORT_EXPIRED':
        return tr('The preview expired. Choose the file again.', '预览已过期，请重新选择文件。');
      case 'MODEL_PRICE_INVALID':
        return tr('Enter a valid price for both input and output.', '请输入有效的输入和输出价格。');
      case 'MODEL_NO_ELIGIBLE_CANDIDATE':
        return noCandidateMessage();
      case 'MODEL_SELECTION_REQUIRED':
      case 'MODEL_UNAVAILABLE':
      case 'MODEL_NOT_CONFIGURED':
      case 'NO_MODEL':
        return tr('Choose an available model in Models & Providers.', '请在「模型与供应商」中选择可用模型。');
      case 'MODEL_RUNTIME_MISSING':
      case 'MODEL_RUNTIME_DISCONNECTED':
      case 'MODEL_RUNTIME_SETUP_FAILED':
        return tr(
          'The model runtime could not start. Prepare it again in Models & Providers.',
          '模型运行时无法启动。请在「模型与供应商」里重新准备。',
        );
      case 'MODEL_RUNTIME_DOWNLOAD_FAILED':
      case 'MODEL_RUNTIME_ASSET_UNAVAILABLE':
        return tr(
          'Could not download the model runtime. Check your connection and try again.',
          '下载模型运行时失败。请检查网络后重试。',
        );
      case 'MODEL_RUNTIME_DOWNLOAD_SOURCE':
      case 'MODEL_RUNTIME_VERIFICATION_FAILED':
        return tr(
          'The runtime download failed verification. Try downloading it again.',
          '运行时下载未通过校验。请重新下载。',
        );
      case 'MODEL_RUNTIME_DISK_FULL':
        return tr('Free up disk space and try again.', '请释放磁盘空间后重试。');
      case 'MODEL_RUNTIME_PLATFORM_UNSUPPORTED':
        return tr('This runtime is unavailable for this Mac.', '此运行时暂不支持这台 Mac。');
      case 'MODEL_RUNTIME_OVERRIDE_MISSING':
        return tr(
          'This connection’s runtime could not be found. Choose the app-managed version in Models & Providers.',
          '找不到此连接的运行时。请在「模型与供应商」中选择应用管理的版本。',
        );
      case 'MODEL_RUNTIME_CANCELLED':
        return tr('Runtime setup was cancelled. You can try again.', '运行时准备已取消，可以重试。');
      case 'MCP_SECRET_CONFIRM_REQUIRED':
        return tr(
          'Re-enter the sensitive variables for this changed program, or explicitly clear them.',
          '程序配置已改变。请重新填写敏感变量，或明确清除原值。',
        );
      case 'MCP_URL_INVALID':
        return tr('Enter a valid HTTPS URL or localhost address.', '请输入有效的 HTTPS 地址或本机回环地址。');
      case 'MCP_COMMAND_NOT_FOUND':
        return tr(
          'Could not find this command on your Mac. Install it or choose the executable path directly.',
          '未在当前 Mac 找到该命令，请先安装或直接选择可执行文件路径。',
        );
      case 'MCP_COMMAND_INVALID':
      case 'MCP_COMMAND_CHANGED':
        return tr(
          'The local MCP command is invalid or changed. Re-check its path and test again.',
          '本机 MCP 命令无效或已变动，请检查路径后重新测试。',
        );
      case 'MCP_START_FAILED':
        return tr(
          'Could not start the local MCP command. Check its path, arguments, and permissions.',
          '本机 MCP 命令启动失败，请检查路径、启动参数与运行权限。',
        );
      case 'MCP_DISCONNECTED':
        return tr(
          'The MCP server closed the connection unexpectedly. Retry or check server logs.',
          'MCP 服务意外断开连接，请重试或查看服务端日志。',
        );
      case 'MCP_AUTH_REQUIRED':
        return tr('This app requires sign-in before connecting.', '此应用需要先完成登录授权后才能连接。');
      case 'MCP_AUTH_EXPIRED':
        return tr('Sign-in expired. Please sign in again.', '登录授权已过期，请重新登录。');
      case 'MCP_AUTH_FAILED':
        return tr(
          'The server rejected the current credentials or permissions (403). Check your token or sign in again.',
          '服务端拒绝了当前凭据或权限（403），请检查令牌或重新登录。',
        );
      case 'MCP_OAUTH_CLIENT_REQUIRED':
        return tr(
          'This server does not support automatic registration. Enter a Client ID in Custom OAuth app.',
          '该服务端不支持自动注册，请在「自定义 OAuth 应用」中填写 Client ID。',
        );
      case 'MCP_OAUTH_DISCOVERY_FAILED':
        return tr('Could not discover OAuth endpoints for this server.', '无法发现该服务的 OAuth 授权端点。');
      case 'MCP_OAUTH_PKCE_UNSUPPORTED':
        return tr(
          'This authorization server does not support PKCE (S256) sign-in.',
          '该授权服务器不支持安全登录所需的 PKCE (S256) 校验。',
        );
      case 'MCP_OAUTH_DENIED':
        return tr('Browser authorization was cancelled or declined.', '浏览器授权已取消或被拒绝。');
      case 'MCP_OAUTH_TIMEOUT':
        return tr('Authorization timed out. Please try signing in again.', '登录授权已超时，请重试。');
      case 'MCP_OAUTH_TOKEN_FAILED':
        return tr(
          'Could not finish token exchange with the authorization server.',
          '与授权服务器交换令牌失败，请检查配置后重试。',
        );
      case 'MCP_OAUTH_REFRESH_FAILED':
        return tr(
          'Could not refresh sign-in credentials. Sign in again to reconnect.',
          '刷新登录状态失败，请重新登录。',
        );
      case 'MCP_INVALID_SCHEMA':
        return toolName
          ? tr(
              `Tool "${toolName}" returned an incompatible parameter schema. Check the app logs for details.`,
              `服务端工具「${toolName}」返回的参数格式不兼容，请在日志中查看详情。`,
            )
          : tr(
              'The server returned an incompatible tool parameter schema. Check the app logs for details.',
              '服务端返回的工具参数格式不兼容，请在日志中查看详情。',
            );
      case 'MCP_SCHEMA_UNSUPPORTED':
        return tr('This tool uses an unsupported parameter schema.', '该工具的参数结构暂不支持。');
      case 'MCP_INVALID_TOOL_INPUT':
        return tr('The tool arguments did not match the server schema.', '工具调用参数与服务端要求不匹配。');
      case 'MCP_PROTOCOL_UNSUPPORTED':
        return tr('This MCP server uses an unsupported protocol version.', '该 MCP 服务端使用的协议版本暂不兼容。');
      case 'MCP_PROTOCOL_ERROR':
        return tr(
          'The MCP server returned a protocol error. Check your account permissions or retry later.',
          'MCP 服务端返回协议错误，请检查账号权限或稍后重试。',
        );
      case 'MCP_INVALID_FRAME':
        return tr(
          'The server returned an unreadable MCP response. Check the endpoint URL and try again.',
          '服务端返回的 MCP 响应格式无法解析，请检查服务地址后重试。',
        );
      case 'MCP_FRAME_TOO_LARGE':
        return tr(
          'The MCP server response exceeded the 4 MB safety limit.',
          'MCP 服务端返回的数据超过 4 MB 安全上限。',
        );
      case 'MCP_TIMEOUT':
        return tr(
          'Timed out waiting for the MCP server to respond. Check your network and try again.',
          '等待 MCP 服务端响应超时，请检查网络或代理后重试。',
        );
      case 'MCP_CONNECTION_FAILED':
        return httpStatus
          ? tr(
              `Could not connect to the MCP server (HTTP ${httpStatus}). Check the address, network, or authorization.`,
              `无法连接该 MCP 服务（HTTP ${httpStatus}），请检查地址、网络或授权状态。`,
            )
          : tr(
              'Could not reach the MCP server. Check the address and network, then try again.',
              '无法连接该 MCP 服务，请检查地址和网络后重试。',
            );
      case 'MCP_DIRECTORY_LIMIT':
        return tr('This server exposed more tools than TideHand supports.', '该服务返回的工具数量超出了搭把手的上限。');
      case 'MCP_DIRECTORY_CHANGED':
        return tr(
          'The server tool list changed. Run Test connection to refresh it.',
          '服务端工具列表已更新，请重新点击「测试连接」刷新。',
        );
      case 'MCP_DUPLICATE_TOOL':
        return toolName
          ? tr(
              `The server advertised duplicate tool name "${toolName}".`,
              `服务端返回了重复的工具名称「${toolName}」。`,
            )
          : tr('The server advertised duplicate tool names.', '服务端返回了重复的工具名称。');
      case 'MCP_INVALID_CURSOR':
        return tr(
          'The server returned an invalid pagination cursor while listing tools.',
          '拉取工具列表时服务端返回了异常分页游标。',
        );
      case 'MCP_SERVER_CHANGED':
        return tr(
          'This app configuration changed during the request. Reload and try again.',
          '配置在请求期间已变更，请重试。',
        );
      case 'CHANNEL_CREDENTIAL_REQUIRED':
        return tr('Enter the required channel credentials and try again.', '请填写完整的渠道应用凭证后重试。');
      case 'CHANNEL_INVALID_TOKEN':
        return tr(
          'The channel rejected these credentials. Check the App Secret or Bot Token.',
          '渠道拒绝了凭证，请检查 App Secret 或 Bot Token。',
        );
      case 'CHANNEL_CONFLICT':
        return tr(
          'Another client is already polling this bot token. Stop the other instance and reconnect.',
          '另一端正在使用同一机器人连接，请停止后点击重连。',
        );
      case 'CHANNEL_NETWORK_ERROR':
      case 'CHANNEL_CONNECT_FAILED':
        return tr(
          'Could not reach the messaging platform. Check your network and try again.',
          '无法连接消息平台，请检查网络后重试。',
        );
      case 'CHANNEL_OWNER_REQUIRED':
        return tr(
          'Send a direct message to the bot first to bind the owner.',
          '请先给机器人发送一条私聊消息完成认主。',
        );
      case 'BROWSER_NOT_FOUND':
        return tr(
          'No supported Chromium browser was found on this device.',
          '未在本机找到可用的 Chromium 浏览器引擎。',
        );
      case 'BROWSER_DOMAIN_BLOCKED':
        return tr('This domain is not in the browser allowlist.', '该域名不在内置浏览器允许名单中。');
      case 'BROWSER_SSRF_BLOCKED':
        return tr(
          'Blocked access to a protected internal or metadata address.',
          '已拦截对受保护内网或云元数据地址的访问。',
        );
      case 'BROWSER_DISABLED':
        return tr(
          'Enable Built-in Browser in Settings → Apps → Local first.',
          '请先在「设置 → 应用 → 本机能力」中启用内置浏览器。',
        );
      case 'BROWSER_PROFILE_NOT_FOUND':
        return tr('The selected browser profile no longer exists.', '所选浏览器配置档案不存在或已删除。');
      case 'BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED':
        return tr(
          'Interactive browser handoff is unavailable during unattended Flow or scheduled runs.',
          '后台定时或流程运行中无法发起交互式人工接管。',
        );
      case 'BROWSER_SECRET_TAINT_BLOCKED':
        return tr(
          'Script evaluation is blocked on pages with sensitive password or payment fields.',
          '当前页面包含密码或支付等敏感输入，已拦截页面脚本执行。',
        );
      case 'BROWSER_HUMAN_TAKEOVER_ACTIVE':
        return tr(
          'Human takeover is active; hand control back to resume browser automation.',
          '当前处于人工接管状态，请先交还控制权后再继续自动化操作。',
        );
      case 'BROWSER_STALE_REF':
        return tr(
          'The page changed since the last snapshot. Take a fresh snapshot and retry.',
          '页面内容已变化，请重新获取页面快照后再操作。',
        );
      case 'BROWSER_LANE_BUSY':
        return tr(
          'This browser profile is busy with another task. Retry shortly.',
          '该浏览器配置档案正忙，请稍后重试。',
        );
      case 'BROWSER_WINDOW_UNAVAILABLE':
        return tr(
          'Opening the built-in browser window requires the TideHand desktop app.',
          '打开内置浏览器窗口需要在搭把手桌面端中操作。',
        );
      case 'BROWSER_HANDOFF_CANCELLED':
        return tr('Browser handoff was cancelled before resuming.', '已取消内置浏览器人工接管，未继续后续操作。');
      case 'BROWSER_SCRIPT_TIMEOUT':
        return tr(
          'The browser automation script timed out before finishing.',
          '浏览器自动化脚本执行超时，已自动终止。',
        );
      case 'BROWSER_SCRIPT_STEP_LIMIT':
        return tr(
          'The browser automation script reached its maximum step limit.',
          '浏览器自动化脚本达到单次步数上限。',
        );
      case 'BROWSER_SCRIPT_SYNTAX_ERROR':
      case 'BROWSER_SCRIPT_FAILED':
        return tr('The browser automation script failed to run.', '浏览器自动化脚本执行失败。');
      case 'BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED':
        return tr(
          'Blocked a sensitive action inside a batch browser script. Run it interactively with approval instead.',
          '已拦截批量脚本中的敏感操作，请改用单步交互确认执行。',
        );
      case 'BROWSER_COOKIE_SITE_INVALID':
        return tr(
          'Enter a single site domain such as x.com or github.com.',
          '请输入单个站点域名（如 x.com 或 github.com）。',
        );
      case 'BROWSER_COOKIE_GOOGLE_REFUSED':
        return tr(
          'Google binds sessions to the original browser. Please sign in directly inside the TideHand Browser window.',
          'Google 会绑定原始浏览器会话，请直接在搭把手内置浏览器窗口中登录。',
        );
      case 'BROWSER_COOKIE_KEY_DENIED':
        return tr(
          'Could not read the browser key from macOS Keychain. Try pasting exported JSON or cookies.txt instead.',
          '未能从 macOS 钥匙串读取浏览器密钥，可改用粘贴 JSON 或 cookies.txt 导入。',
        );
      case 'BROWSER_COOKIE_PARSE_FAILED':
        return tr(
          'Could not parse cookies. Paste a valid JSON array or Netscape cookies.txt.',
          '无法解析 Cookie 内容，请粘贴有效的 JSON 数组或 Netscape cookies.txt。',
        );
      case 'BROWSER_COOKIE_READ_FAILED':
        return tr(
          'Could not read the selected browser profile cookie database.',
          '无法读取所选浏览器配置档案的 Cookie 数据库。',
        );
      case 'BROWSER_COOKIE_NOTHING_FOUND':
        return tr('No active cookies were found for that site.', '未找到该站点的有效登录态 Cookie。');
      case 'TOOL_RESULT_NOT_FOUND':
        return tr('The cached tool output is no longer available for this run.', '该条缓存的工具输出已过期或不存在。');
      case 'LOCAL_API_CLIENT_LIMIT':
        return tr(
          'Too many authorized local apps. Revoke unused entries first.',
          '已授权的本机应用数量已达上限，请先撤销不再使用的条目。',
        );
      case 'LOCAL_API_CLIENT_NOT_FOUND':
      case 'AUTHORIZE_REQUEST_NOT_FOUND':
        return tr('This authorization request expired or was already handled.', '该授权申请已过期或已处理。');
      case 'COMPUTER_DISABLED':
        return tr(
          'Enable macOS Computer Use in Settings → Apps → Local first.',
          '请先在「设置 → 应用 → 本机能力」中启用 macOS 桌面控制。',
        );
      case 'COMPUTER_DRIVER_NOT_INSTALLED':
        return tr('Install the open-source cua-driver runtime first.', '请先安装开源 cua-driver 驱动。');
      case 'COMPUTER_DRIVER_VERIFICATION_FAILED':
        return tr(
          'cua-driver failed SHA-256 verification. Please retry.',
          'cua-driver 安装包或二进制 SHA-256 校验失败，请重试。',
        );
      case 'COMPUTER_DRIVER_INSTALL_FAILED':
        return tr(
          'Could not download cua-driver from GitHub Releases. Check your network and retry.',
          '无法从 GitHub 下载 cua-driver，请检查网络后重试。',
        );
      case 'COMPUTER_DRIVER_START_FAILED':
        return tr(
          'cua-driver daemon could not start. Check permissions and try again.',
          'cua-driver 守护进程启动失败，请检查权限后重试。',
        );
      case 'COMPUTER_UNSUPPORTED':
        return tr('Computer Use is only available on macOS.', '桌面控制仅支持在 macOS 上运行。');
      case 'DICTATION_DOWNLOAD_NETWORK':
        return tr(
          'Could not reach the download server. Check your network or system proxy and try again.',
          '无法连接下载服务器。请检查网络连接或系统代理设置后重试。',
        );
      case 'DICTATION_DOWNLOAD_TIMEOUT':
        return tr(
          'The download timed out or stalled. Check your connection and try again — already verified files will be reused.',
          '下载超时或传输中断。请检查网络稳定性后重试，已校验完成的文件会自动跳过。',
        );
      case 'DICTATION_DOWNLOAD_UNAVAILABLE':
        return tr(
          'The speech asset server is temporarily unavailable or rate-limited. Try again later or check your network.',
          '离线语音文件暂时无法获取（服务器不可用或触发限流）。请稍后重试或检查网络代理。',
        );
      case 'DICTATION_DOWNLOAD_SOURCE':
        return tr(
          'Download redirect failed security verification. Check your network proxy and try again.',
          '下载重定向地址未通过安全校验，已中止下载。请检查网络代理后重试。',
        );
      case 'DICTATION_ASSET_CORRUPT':
        return tr(
          'The downloaded speech file failed integrity verification and was cleared. Please try downloading again.',
          '下载的文件完整性校验未通过，已自动清理损坏文件，请重新点击下载。',
        );
      case 'DICTATION_EXTRACT_FAILED':
        return tr(
          'Could not unpack or verify the offline speech runtime. Ensure enough free disk space and try again.',
          '语音运行环境解压或自检失败。请确认磁盘空间充足后重试。',
        );
      case 'DICTATION_DISK_FULL':
        return tr(
          'Not enough free disk space to save the offline speech model. Free up space and try again.',
          '本机磁盘可用空间不足，无法保存离线语音模型。请释放磁盘空间后重试。',
        );
      case 'DICTATION_PLATFORM_UNSUPPORTED':
        return tr(
          'Local offline dictation is not supported on this platform.',
          '本机离线语音引擎暂不支持当前系统架构。',
        );
      case 'DICTATION_DOWNLOAD_CANCELLED':
        return tr('Download cancelled.', '已取消本次下载。');
      case 'DICTATION_INSTALL_IN_PROGRESS':
        return tr(
          'A voice download is already in progress. Wait for it to finish or cancel it first.',
          '正在下载离线语音组件，请等待当前任务完成或先取消。',
        );
      case 'DICTATION_DOWNLOAD_FAILED':
        return tr(
          'Could not finish downloading offline speech assets. Check your network or system proxy and try again.',
          '离线语音组件下载未完成。请检查网络连接或系统代理设置后重试。',
        );
      case 'DICTATION_LOCAL_NOT_INSTALLED':
        return tr(
          'The selected offline speech model is not downloaded yet. Download it in Voice input settings first.',
          '当前所选离线语音模型尚未下载，请先在语音输入设置中按需下载。',
        );
      case 'DICTATION_LOCAL_BINARY_MISSING':
        return tr(
          'The local offline speech runtime is missing. Download it again in Voice input settings.',
          '本机离线语音运行环境缺失，请在语音输入设置中重新下载。',
        );
      case 'DICTATION_LOCAL_INFERENCE_FAILED':
        return tr(
          'Local offline transcription failed. Try again or reinstall the speech model.',
          '本机离线语音识别失败，请重试或重新下载该模型。',
        );
      case 'DICTATION_CLOUD_NOT_CONFIGURED':
        return tr(
          'No cloud transcription service is configured yet. Choose a provider or enter a custom endpoint.',
          '尚未配置云端语音转写服务，请先复用已有供应商或填写独立语音端点。',
        );
      case 'DICTATION_INSECURE_ENDPOINT':
        return tr(
          'Use an HTTPS URL or localhost address for the speech endpoint.',
          '语音服务端点必须使用 HTTPS 或本机回环地址。',
        );
      case 'DICTATION_AUDIO_INVALID':
      case 'DICTATION_AUDIO_TOO_LARGE':
      case 'DICTATION_AUDIO_REQUIRED':
        return tr(
          'The recording is empty or exceeds the 5-minute limit. Please record again.',
          '录音数据无效或超过 5 分钟上限，请重新录音。',
        );
      case 'TOOL_PERMISSION_REQUIRED':
      case 'TOOL_GRANT_CHANGED':
        return tr('Review the tool grant in Settings before trying again.', '请在设置中检查工具授权后重试。');
      case 'RUN_NOT_FOUND':
      case 'NOT_FOUND':
        return tr('This item is no longer available.', '该项目已不可用。');
      case 'RPC_TIMEOUT':
        return tr(
          'Timed out waiting for the remote computer to respond. TideHand is verifying the connection — retry or switch back to This Mac.',
          '等待远程电脑响应超时。正在自动校验并恢复中继连接，可稍后重试或切回本机。',
        );
      case 'HOST_OFFLINE':
      case 'TRANSPORT_CLOSED':
        return tr(
          'The remote computer is temporarily offline or reconnecting.',
          '远程电脑暂时离线或正在重连，请稍候或切回本机。',
        );
      case 'REMOTE_HOST_ACTION_LOCAL_ONLY':
        return tr(
          'Not editable over relay/remote mode. Change this on the host computer.',
          '中继模式暂不支持修改，请在被控主机本机操作。',
        );
      case 'REMOTE_PRIVILEGE_REQUIRED':
        return tr(
          'Elevating host privileges or workspace paths requires direct access on the host computer.',
          '涉及提高宿主机权限或修改工作区目录，请在被控主机本机操作。',
        );
      case 'ACTION_UNSUPPORTED':
      case 'UNAVAILABLE':
        return tr('This operation is unavailable.', '此操作当前不可用。');
      default:
        return tr('The operation could not finish.', '操作未能完成。');
    }
  }
  const shouldShowModelSettingsLink = () => {
    const code = errorCode();
    return (
      props.showCode !== false &&
      !props.onRetry &&
      ((code.startsWith('MODEL_RUNTIME_') && code !== 'MODEL_RUNTIME_CANCELLED') ||
        code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
        code === 'MODEL_SELECTION_REQUIRED' ||
        code === 'MODEL_TOOLS_UNVERIFIED' ||
        code === 'MODEL_AUTH_REQUIRED' ||
        code === 'MODEL_AUTH_FAILED' ||
        code === 'MODEL_CONNECTION_DISABLED' ||
        code === 'MODEL_DISABLED')
    );
  };
  const shouldShowRawCode = () => {
    if (props.showCode === false) return false;
    const code = errorCode();
    // Avoid showing cryptic bare routing or remote-mode codes when human-readable copy is rendered.
    if (
      code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
      code === 'REMOTE_HOST_ACTION_LOCAL_ONLY' ||
      code === 'REMOTE_PRIVILEGE_REQUIRED'
    ) {
      return false;
    }
    return props.error instanceof HostFailure || typeof props.error === 'string';
  };
  const rawErrRef = () => {
    const fromDetail = typeof props.detail?.errRef === 'string' ? props.detail.errRef : undefined;
    const fromHost = typeof errorDetails()?.errRef === 'string' ? (errorDetails()!.errRef as string) : undefined;
    return fromDetail ?? fromHost;
  };
  const [copiedRef, setCopiedRef] = createSignal(false);
  function copyRef() {
    const ref = rawErrRef() ?? errorCode();
    if (!ref) return;
    try {
      void navigator.clipboard?.writeText(ref);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1_500);
    } catch {
      /* ignore */
    }
  }
  const shouldShowDiagnosticsLink = () => {
    const code = errorCode();
    return (
      props.showCode !== false &&
      (code === 'APPLICATION_ERROR' ||
        code === 'MODEL_PROTOCOL_ERROR' ||
        code === 'MODEL_PROTOCOL_TIMEOUT' ||
        code === 'MCP_PROTOCOL_ERROR' ||
        code === 'MCP_START_FAILED' ||
        code === 'EXECUTION_FAILED' ||
        Boolean(rawErrRef()))
    );
  };
  return (
    <Show when={props.error}>
      <div class="inline-feedback" role="alert">
        <span>
          {message()}{' '}
          <Show when={shouldShowRawCode()}>
            <small>{props.error instanceof HostFailure ? props.error.code : String(props.error)}</small>
          </Show>
        </span>
        <Show when={rawErrRef()}>
          {(ref) => (
            <button
              type="button"
              class="diag-ref-pill"
              onClick={copyRef}
              title={tr('Copy error reference', '复制错误参考码')}
            >
              {copiedRef() ? tr('Copied', '已复制') : ref()}
            </button>
          )}
        </Show>
        <Show
          when={
            props.onRetry &&
            errorCode() !== 'REMOTE_HOST_ACTION_LOCAL_ONLY' &&
            errorCode() !== 'REMOTE_PRIVILEGE_REQUIRED'
          }
        >
          <Action onClick={props.onRetry}>{tr('Retry', '重试')}</Action>
        </Show>
        <Show when={shouldShowModelSettingsLink()}>
          <a class="text-link" href={href('settings/models')}>
            {tr('Models & Providers', '模型与供应商')}
          </a>
        </Show>
        <Show when={shouldShowDiagnosticsLink()}>
          <a class="text-link" href={href('settings/diagnostics')}>
            {tr('Diagnostics', '诊断日志')}
          </a>
        </Show>
      </div>
    </Show>
  );
}

export function Loading(props: { active: boolean }) {
  const { tr } = usePreferences();
  return (
    <Show when={props.active}>
      <p class="muted live-loading" role="status">
        {tr('Loading…', '正在加载…')}
      </p>
    </Show>
  );
}

export function LiveForm(
  props: ParentProps<{
    onSubmit: () => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
    label?: string;
    disabled?: boolean;
  }>,
) {
  const { t, tr } = usePreferences();
  const action = createHostAction();
  return (
    <form
      class="live-form"
      aria-busy={action.pending() ? 'true' : 'false'}
      onSubmit={(event) => {
        event.preventDefault();
        void action.execute(props.onSubmit, props.onSuccess);
      }}
    >
      {props.children}
      <footer>
        <ErrorNotice error={action.error()} />
        <button type="submit" class="action primary" disabled={props.disabled || action.pending()}>
          {action.pending() ? tr('Working…', '正在处理…') : (props.label ?? t('save'))}
        </button>
      </footer>
    </form>
  );
}

export function CommandButton(props: {
  action: string;
  input: () => Record<string, unknown>;
  label: string;
  disabled?: boolean;
  primary?: boolean;
  confirm?: string;
  showCode?: boolean;
  onSuccess?: (result: unknown) => void;
}) {
  const command = createHostAction();
  const [confirming, setConfirming] = createSignal(false);
  const { t, tr } = usePreferences();
  const submit = () => {
    setConfirming(false);
    void command.execute(() => invoke(props.action, props.input()), props.onSuccess);
  };
  return (
    <div class="command">
      <Show
        when={!confirming()}
        fallback={
          <div class="actions">
            <span>{props.confirm}</span>
            <Action onClick={() => setConfirming(false)}>{t('cancel')}</Action>
            <Action primary onClick={submit}>
              {tr('Confirm', '确认')}
            </Action>
          </div>
        }
      >
        <Action
          disabled={props.disabled || command.pending()}
          primary={props.primary}
          onClick={() => (props.confirm ? setConfirming(true) : submit())}
        >
          {command.pending() ? tr('Working…', '正在处理…') : props.label}
        </Action>
      </Show>
      <ErrorNotice error={command.error()} showCode={props.showCode} />
    </div>
  );
}

export type SelectOption = { value: string; label: string; disabled?: boolean };
export function SelectField(props: {
  label: string;
  value: string;
  items: readonly SelectOption[];
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <label class="field">
      <span>{props.label}</span>
      <select
        required={props.required}
        value={props.value}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        <For each={props.items}>
          {(item) => (
            <option value={item.value} disabled={item.disabled} selected={item.value === props.value}>
              {item.label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

export function CheckField(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label class="check-field">
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      {props.label}
    </label>
  );
}

export function SwitchControl(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      class="switch-control"
      aria-label={props.label}
      aria-checked={props.checked ? 'true' : 'false'}
      disabled={props.disabled}
      onClick={(event) => {
        event.stopPropagation();
        props.onChange(!props.checked);
      }}
    />
  );
}

export function SwitchField(props: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div class="switch-row">
      <div class="switch-copy">
        <span>{props.label}</span>
        <Show when={props.description}>
          <small class="muted">{props.description}</small>
        </Show>
      </div>
      <SwitchControl label={props.label} checked={props.checked} disabled={props.disabled} onChange={props.onChange} />
    </div>
  );
}

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(locale: string, timeZone?: string): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timeZone ?? ''}`;
  let formatter = dateTimeFormatterCache.get(key);
  if (!formatter) {
    if (dateTimeFormatterCache.size >= 32) {
      const oldest = dateTimeFormatterCache.keys().next();
      if (!oldest.done) dateTimeFormatterCache.delete(oldest.value);
    }
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone });
    dateTimeFormatterCache.set(key, formatter);
  }
  return formatter;
}

export function timestamp(value: number | undefined, locale: string, timeZone?: string) {
  return typeof value === 'number' && Number.isFinite(value)
    ? getDateTimeFormatter(locale, timeZone).format(value)
    : '—';
}

const statusLabels: Record<string, [string, string]> = {
  queued: ['Queued', '排队中'],
  preparing: ['Preparing', '准备中'],
  dispatching: ['Dispatching', '派发中'],
  running: ['Running', '运行中'],
  waiting_input: ['Waiting for input', '等待输入'],
  waiting_approval: ['Waiting for approval', '等待授权'],
  cancelling: ['Cancelling', '正在停止'],
  succeeded: ['Succeeded', '成功'],
  partial: ['Partially completed', '部分完成'],
  failed: ['Failed', '失败'],
  cancelled: ['Cancelled', '已取消'],
  interrupted: ['Interrupted', '已中断'],
  claimed: ['Claimed', '已认领'],
  skipped: ['Skipped', '已跳过'],
  missed: ['Missed', '已错过'],
  blocked: ['Blocked', '已阻塞'],
  pending: ['Pending', '待处理'],
  expired: ['Expired', '已过期'],
  rejected: ['Rejected', '已拒绝'],
  denied: ['Denied', '已拒绝'],
  allowed: ['Allowed', '已授权'],
  approved: ['Approved', '已授权'],
  applied: ['Applied', '已采纳'],
  answered: ['Answered', '已回答'],
  ignored: ['Ignored', '已忽略'],
  closed: ['Closed', '已结束'],
  awaiting: ['Awaiting reply', '等待回复'],
  awaiting_reply: ['Awaiting reply', '等待回复'],
  responded: ['Answered', '已回答'],
  ready: ['Ready', '可用'],
  accepted: ['Accepted', '已接受'],
  configured: ['Configured', '已配置'],
  confirmed: ['Confirmed', '已确认'],
  unknown: ['Needs verification', '需核实'],
  revoked: ['Revoked', '已撤销'],
  connected: ['Connected', '已连接'],
  connecting: ['Connecting', '连接中'],
  offline: ['Offline', '已停用'],
  conflict: ['Conflict', '连接冲突'],
  error: ['Error', '异常'],
  idle: ['Idle', '未配置'],
  MCP_INVALID_SCHEMA: ['Incompatible tool schema', '工具参数格式不兼容'],
  MCP_SCHEMA_UNSUPPORTED: ['Unsupported schema', '参数结构暂不支持'],
  MCP_INVALID_TOOL_INPUT: ['Invalid tool arguments', '工具参数不匹配'],
  MCP_PROTOCOL_UNSUPPORTED: ['Unsupported protocol', '协议版本不兼容'],
  MCP_PROTOCOL_ERROR: ['Protocol error', '服务端协议错误'],
  MCP_INVALID_FRAME: ['Invalid response', '服务端响应异常'],
  MCP_FRAME_TOO_LARGE: ['Response too large', '响应内容过大'],
  MCP_TIMEOUT: ['Connection timed out', '连接超时'],
  MCP_CONNECTION_FAILED: ['Connection failed', '连接失败'],
  MCP_AUTH_REQUIRED: ['Sign-in required', '需要登录授权'],
  MCP_AUTH_EXPIRED: ['Authorization expired', '登录授权已过期'],
  MCP_AUTH_FAILED: ['Authorization rejected', '凭据或权限被拒绝'],
  MCP_OAUTH_DISCOVERY_FAILED: ['OAuth discovery failed', 'OAuth 端点发现失败'],
  MCP_OAUTH_CLIENT_REQUIRED: ['Client ID required', '需要填写 OAuth 客户端 ID'],
  MCP_OAUTH_PKCE_UNSUPPORTED: ['PKCE unsupported', '不支持安全登录校验'],
  MCP_OAUTH_TOKEN_FAILED: ['Sign-in failed', '令牌交换失败'],
  MCP_OAUTH_DENIED: ['Sign-in cancelled', '登录授权已取消'],
  MCP_OAUTH_TIMEOUT: ['Sign-in timed out', '登录授权超时'],
  MCP_OAUTH_REFRESH_FAILED: ['Token refresh failed', '登录状态刷新失败'],
  MCP_DIRECTORY_LIMIT: ['Too many tools', '工具数量超出上限'],
  MCP_DIRECTORY_CHANGED: ['Tools changed — re-test', '工具列表已变更，请重新测试'],
  MCP_DUPLICATE_TOOL: ['Duplicate tool name', '工具名称重复'],
  MCP_INVALID_CURSOR: ['Pagination error', '工具分页异常'],
  MCP_START_FAILED: ['Failed to start command', '本机命令启动失败'],
  MCP_DISCONNECTED: ['Disconnected', '连接已断开'],
  MCP_COMMAND_NOT_FOUND: ['Command not found', '未找到本机命令'],
  MCP_COMMAND_INVALID: ['Invalid command', '本机命令无效'],
  MCP_COMMAND_CHANGED: ['Command changed', '本机命令已变更'],
  MCP_SERVER_CHANGED: ['Configuration changed', '配置已变更'],
  MCP_URL_INVALID: ['Invalid URL', '服务地址无效'],
  MCP_SECRET_UNAVAILABLE: ['Credentials unavailable', '凭据不可用'],
};

export function statusLabel(value: string, translate: (english: string, chinese: string) => string) {
  const copy = statusLabels[value];
  return copy ? translate(...copy) : value;
}

export function Status(props: { value: string }) {
  const { tr } = usePreferences();
  return <span class="live-status">{statusLabel(props.value, tr)}</span>;
}
