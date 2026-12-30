import { defineMessages } from '../../message';

export const enErrors = defineMessages('errors', {
  'errors.fallback.generic': 'The operation could not finish.',
  'errors.fallback.invalidInput': 'Check the input and try again.',
  'errors.fallback.notFound': 'This item is no longer available.',
  'errors.fallback.permission': 'Permission denied for this operation.',
  'errors.fallback.network': 'Network request failed. Check your connection and try again.',
  'errors.fallback.browser': 'Browser automation could not complete this step.',
  'errors.fallback.channel': 'Channel integration encountered an error.',
  'errors.fallback.model': 'Model request could not be completed. Check Models & Providers.',
  'errors.fallback.remote': 'Remote host connection failed. Check host status and try again.',
  'errors.fallback.storage': 'Local storage operation failed. Try again or inspect diagnostics.',
  'errors.fallback.conflict': 'This item changed. Reload it and try again.',
  'errors.fallback.cancelled': 'Operation was cancelled.',
  'errors.ui.copyRef': 'Copy error reference',
  'errors.ui.diagnostics': 'Diagnostics',
  'errors.ui.working': 'Working…',
  'errors.turn.title': 'Could not finish this turn',
  'errors.turn.interruptedTitle': 'This turn was interrupted',
  'errors.turn.replyFailed': 'Reply failed',
  'errors.turn.replyInterrupted': 'Reply interrupted',
  'errors.turn.editAndResend': 'Edit & resend',
  'errors.turn.viewSchedule': 'View schedule',
  'errors.turn.technicalDetails': 'Technical details',
  'errors.turn.copySummary': 'Copy diagnostic summary',
  'errors.turn.modelSettings': 'Model settings',
  'errors.turn.resetModelAndRetry': 'Reset to default & retry',
  'errors.turn.runDetails': 'Run details',
  'errors.turn.dismiss': 'Dismiss error',
  'errors.turn.modelLabel': 'Model',
  'errors.turn.codeLabel': 'Error code',
  'errors.turn.detailLabel': 'Details',
  'errors.turn.fieldLabel': 'Field',
  'errors.turn.stderrLabel': 'Stderr',
  'errors.candidate.prefixNamed': 'Selected model ({target}) ',
  'errors.candidate.prefixGeneric': 'The selected model ',
  'errors.candidate.MODEL_TOOLS_UNVERIFIED':
    '{prefix}has not been verified for controlled tool calling yet. Run a tool test in Models & Providers or switch to a tool-capable model.',
  'errors.candidate.MODEL_AUTH_REQUIRED':
    '{prefix}needs sign-in or updated credentials. Reconnect or check credentials in Models & Providers.',
  'errors.candidate.MODEL_CONNECTION_DISABLED':
    '{prefix}or its provider connection is currently disabled. Re-enable it in Models & Providers or choose another model.',
  'errors.candidate.MODEL_QUOTA_EXHAUSTED':
    '{prefix}has exhausted its available quota. Wait for the quota window to reset or switch to another source.',
  'errors.candidate.MODEL_QUOTA_BELOW_RESERVE':
    '{prefix}is at or below the route’s quota reserve floor. Wait for quota reset, lower the reserve floor, or switch to another source.',
  'errors.candidate.MODEL_CREDITS_DISABLED':
    '{prefix}ran out of included quota and paid credits are turned off. Enable paid credits in Models & Providers or switch models.',
  'errors.candidate.MODEL_ACCOUNT_PAUSED':
    '{prefix}is paused for new tasks. Resume this account in Models & Providers or choose another model.',
  'errors.candidate.MODEL_CONCURRENCY_LIMIT':
    '{prefix}has reached its concurrent run limit. Retry shortly or increase the limit in Models & Providers.',
  'errors.candidate.MODEL_UNVERIFIED':
    '{prefix}has not passed connection verification yet. Test it in Models & Providers or switch to a verified model.',
  'errors.candidate.MODEL_NOT_FOUND':
    '{prefix}is no longer available in the provider catalog or its connection was removed. Choose another model in Settings.',
  'errors.candidate.MODEL_EFFORT_UNAVAILABLE':
    '{prefix}does not support the selected reasoning effort or fast tier. Adjust the tier and try again.',
  'errors.candidate.MODEL_IMAGES_UNSUPPORTED': '{prefix}does not support image input.',
  'errors.candidate.default':
    'No eligible model candidate is available for this run. Check your provider connections and model selection in Models & Providers.',
  'errors.host.VERSION_CONFLICT': 'This item changed. Reload it and try again.',
  'errors.host.INVALID_INPUT': 'Check the input and try again.',
  'errors.host.INVALID_DIRECTORY': 'Choose a valid existing folder path and try again.',
  'errors.host.INVALID_FLOW_STEP': 'Check the flow steps and fix any incomplete step settings.',
  'errors.host.INVALID_MODEL_INPUT': 'Check the model configuration fields and try again.',
  'errors.host.INVALID_TOOL_ARGUMENTS': 'The tool arguments were invalid. Review inputs and try again.',
  'errors.host.MODEL_CREDENTIAL_UNAVAILABLE': 'Check the credentials in model settings.',
  'errors.host.MODEL_LOCAL_ACCOUNT_MISSING': 'No local CLI account was found. Sign in below to continue.',
  'errors.host.MODEL_LOCAL_ACCOUNT_REAUTHORIZE':
    'Sign in to the original local account, or connect a new account in TideHand.',
  'errors.host.MODEL_AUTH_FAILED': 'The provider rejected this credential. Check the API key or sign in again.',
  'errors.host.INVALID_MODEL_DESTINATION': 'Check the address. Use HTTPS or a local service address.',
  'errors.host.MODEL_NOT_FOUND':
    'The service did not return this model or a model directory. Check the address or enter the model ID.',
  'errors.host.MODEL_PROTOCOL_UNAVAILABLE': 'This model requires an API format TideHand does not support.',
  'errors.host.MODEL_PROTOCOL_ERROR': 'The model provider returned a protocol error. Retry or check provider logs.',
  'errors.host.EXECUTION_UNKNOWN':
    'One or more external actions could not be verified before this turn ended. Check whether the action already took effect before retrying.',
  'errors.host.EXECUTION_UNKNOWN_SCHEDULE':
    'One or more external actions could not be verified before this scheduled run ended. Check whether the action already took effect before running this schedule again.',
  'errors.host.EXECUTION_UNKNOWN_RETRY_CLAUSE': 'before retrying.',
  'errors.host.EXECUTION_UNKNOWN_SCHEDULE_CLAUSE': 'before running this schedule again.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP':
    'Stopped automatically after the model got stuck repeating tool calls. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONSECUTIVE':
    'Stopped automatically after the model repeated the same tool call {count} times in a row without progress. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONSECUTIVE_NAMED':
    'Stopped automatically after the model repeated "{tool}" {count} times in a row without progress. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_PINGPONG':
    'Stopped automatically after the model alternated between the same tool calls ({count} steps) without progress. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_ROTATION':
    'Stopped automatically after the model cycled through the same tool calls ({count} steps) without progress. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT':
    'Stopped automatically after repeated invalid tool arguments ({count} times). Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT_NAMED':
    'Stopped automatically after repeated invalid arguments to "{tool}" ({count} times). Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_PROTOCOL_TIMEOUT':
    'Timed out waiting for the model provider response. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_TURN_STALL_TIMEOUT':
    'Stopped automatically after prolonged inactivity. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.EXECUTION_UNKNOWN_REPETITION_LOOP':
    'Stopped automatically after the model repeated the same text in a loop. Earlier external actions may have already taken effect—verify before retrying.',
  'errors.host.MODEL_STREAM_INTERRUPTED':
    'The model response stream was interrupted by a network change or reset. Completed steps were not affected and you can safely retry.',
  'errors.host.LOCAL_PROXY_UNREACHABLE':
    'The local outbound proxy refused the connection. Check that your local proxy service is running and try again.',
  'errors.host.MODEL_OUTPUT_TRUNCATED':
    'The model hit its output token limit before generating a final reply. Retry or switch to a model with a higher output limit.',
  'errors.host.MODEL_OUTPUT_TRUNCATED_REASONING':
    'Thinking used up most of the output token budget before generating a reply. Lower reasoning effort, compact the conversation, or switch models and retry.',
  'errors.host.MODEL_OUTPUT_TRUNCATED_REASONING_TOKENS':
    'Thinking used up most of the output token budget ({outputTokens} output tokens, {reasoningTokens} reasoning) before generating a reply. Lower reasoning effort, compact the conversation, or switch models and retry.',
  'errors.host.MODEL_CONTENT_FILTERED':
    'The model provider blocked this response under its content safety policy. Retry with adjusted wording or switch to another model.',
  'errors.host.MODEL_PROTOCOL_TIMEOUT': 'Timed out waiting for the model provider response. Please retry.',
  'errors.host.MODEL_PROTOCOL_TIMEOUT_TOTAL':
    'This run reached the maximum cumulative model processing time and was stopped automatically. No persistent write actions were executed; narrow the scope or switch to a faster model and retry.',
  'errors.host.MODEL_TURN_STALL_TIMEOUT':
    'This turn produced no activity for an extended period and was stopped automatically. Please retry.',
  'errors.host.MODEL_REPETITION_LOOP_DETECTED':
    'The model got stuck repeating the same text and this turn was stopped automatically. Retry or send a new message to continue.',
  'errors.host.MODEL_CONTEXT_OVERFLOW_COMPACTION_THRASHING':
    'Claude Code stopped after repeated context compactions filled the window again. The session was reset—send your next message to continue in a fresh session, or reduce loaded instructions/tools.',
  'errors.host.SKILL_SECRET_REDACTED':
    'Blocked saving this Skill because it contains a secret or token that triggered redaction.',
  'errors.host.SKILL_FILTER_MARKER_ADDED':
    'Blocked saving this Skill because it copied redacted placeholders ([REDACTED] or •••) from the conversation.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED':
    'The model got stuck repeating tool calls and this turn was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_CONSECUTIVE':
    'The model repeated the same tool call {count} times in a row without progress and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_CONSECUTIVE_NAMED':
    'The model repeated "{tool}" {count} times in a row without progress and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_PINGPONG':
    'The model alternated repeatedly between the same tool calls ({count} steps) without progress and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_ROTATION':
    'The model cycled through the same set of tool calls ({count} steps) without progress and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_CONTRACT':
    'The model repeated invalid tool arguments ({count} times) and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_TOOL_LOOP_DETECTED_CONTRACT_NAMED':
    'The model repeated invalid arguments to "{tool}" ({count} times) and was stopped automatically. Adjust the request or switch models to continue.',
  'errors.host.MODEL_ENDPOINT_FAILED': 'Could not reach the model service. Check the address and try again.',
  'errors.host.MODEL_DUPLICATE_DISPATCH':
    'The model runtime attempted to repeat a turn without a valid tool result. Retry to start a clean turn.',
  'errors.host.MODEL_TOOL_DENIED': 'The model attempted to call a tool that is not authorized for this run.',
  'errors.host.MODEL_TOOL_DENIED_SHELL_DISABLED':
    'The model tried to run a shell command, but Controlled Shell is disabled for this BOT. Enable Shell in BOT settings and retry if you want to allow commands.',
  'errors.host.MODEL_TOOL_DENIED_PLAN_MODE':
    'Write and shell actions are blocked in read-only Plan Mode. Exit Plan Mode and retry to proceed.',
  'errors.host.MODEL_TOOL_DENIED_STRICT_MODE':
    'Native file and shell tools are blocked in strict controlled mode (such as shared sessions, group chats, or restricted background runs).',
  'errors.host.MODEL_TOOL_DENIED_WORKSPACE_UNBOUND':
    'Native file and shell tools require a bound local workspace. Bind a workspace to this BOT and retry.',
  'errors.host.MODEL_TOOL_DENIED_WORKSPACE_WRITE_DISABLED':
    'Workspace writes are disabled for this Flow. Enable workspace write access in Flow settings if file edits are intended.',
  'errors.host.MODEL_TOOL_DENIED_COMPUTER_USE_DISABLED':
    'The model tried to automate desktop GUI input via shell while Computer Use is disabled. Enable Computer Use in Settings and retry if intended.',
  'errors.host.MODEL_TOOL_DENIED_HEADLESS_CHROME':
    'Launching headless Chrome directly from shell is blocked. Use the built-in browser or preview tools instead.',
  'errors.host.MODEL_TOOL_DENIED_DATA_ROOT':
    'Blocked a native tool call that targeted TideHand’s protected internal app data (such as internal databases, encrypted vault, or restricted storage). Retry so the model can use built-in controlled tools instead.',
  'errors.host.MODEL_TOOL_DENIED_KEYCHAIN':
    'Blocked an attempt to access the system Keychain under TideHand’s security policy.',
  'errors.host.MODEL_TOOL_DENIED_RUNTIME_TOKEN':
    'Blocked an attempt to access a protected runtime authentication token under TideHand’s security policy.',
  'errors.host.MODEL_TOOL_DENIED_SENSITIVE_PATH':
    'Blocked an attempt to access a protected sensitive path or credential file (such as keys, dotenv files, or credential directories).',
  'errors.host.MODEL_TOOL_DENIED_PROJECT_METADATA':
    'Blocked an attempt to modify protected project metadata (.tidehand).',
  'errors.host.MODEL_TOOL_DENIED_IMMUTABLE_DIR':
    'Blocked an attempt to modify an AI read-only source directory in this project. Ask the model to write companion notes instead.',
  'errors.host.MODEL_TOOL_DENIED_RUNTIME_DIR': 'Blocked an attempt to access a protected runtime internal directory.',
  'errors.host.MODEL_TOOL_DENIED_OUTSIDE_WORKSPACE':
    'Blocked an attempt to access a path outside the bound workspace and granted directories. Grant directory access or keep operations inside the workspace.',
  'errors.host.MODEL_TOOL_DENIED_READONLY_DIR':
    'Blocked a write attempt inside a read-only directory grant. Grant write access or write to the workspace instead.',
  'errors.host.MODEL_TOOL_DENIED_NATIVE_WEB':
    'Blocked a native web search call because web search is disabled or the request included disallowed local arguments. Enable Web Search in BOT settings if needed.',
  'errors.host.MODEL_TOOL_DENIED_GROUP_SHARING_CHANGED':
    'Group sharing scope changed during this run, so native tool access was tightened and this call was blocked.',
  'errors.host.MODEL_TOOL_DENIED_SUPPRESSED_TOOL':
    'Blocked a tool suppressed by TideHand’s capability routing policy. Retry so the model can use the built-in controlled tool instead.',
  'errors.host.MODEL_TOOL_DENIED_USER_DENIED':
    'You declined the tool permission request and the model stopped without a reply.',
  'errors.host.MODEL_TOOL_DENIED_APPROVAL_UNAVAILABLE':
    'This action requires interactive approval, which is unavailable in background or restricted runs. Adjust the BOT permission policy if unattended execution is intended.',
  'errors.host.MODEL_TOOL_DENIED_APPROVAL_ERROR':
    'The tool approval request failed or was interrupted, so the call was blocked. Please retry.',
  'errors.host.MODEL_TOOL_DENIED_PATH_GUARD':
    'Blocked a file path that failed sandbox safety validation (such as an unresolvable path or symlink escape).',
  'errors.host.MODEL_TOOL_DENIED_POLICY':
    'The tool call was blocked by the active run’s security or permission policy. Expand Technical details to inspect the blocked tool and reason.',
  'errors.host.MODEL_GATEWAY_UNAVAILABLE': 'The local model gateway could not start. Retry or restart TideHand.',
  'errors.host.MODEL_FRAME_TOO_LARGE': 'The model request exceeded the local gateway payload size limit.',
  'errors.host.MODEL_REDIRECT_BLOCKED':
    'The model endpoint returned an HTTP redirect, which was blocked for security. Check the configured address.',
  'errors.host.MODEL_PAYMENT_REQUIRED':
    'The provider reported insufficient balance or billing required (HTTP 402). Check your provider account.',
  'errors.host.MODEL_UPSTREAM_TEMPORARY': 'The model provider is temporarily unavailable. Retry in a moment.',
  'errors.host.MODEL_AUTH_REQUIRED': 'Check the credentials in model settings.',
  'errors.host.MODEL_QUOTA_EXHAUSTED': 'The selected sources are out of quota. Try again after the next reset.',
  'errors.host.MODEL_QUOTA_BELOW_RESERVE':
    'All available sources reached the route’s minimum quota reserve. Wait for quota reset, lower the reserve floor, or add a backup source.',
  'errors.host.MODEL_QUOTA_BELOW_RESERVE_PERCENT':
    'All available sources are at or below the route’s {reservePercent}% quota reserve. Wait for quota reset, lower the reserve floor, or add a backup source.',
  'errors.host.MODEL_QUOTA_TIMEOUT': 'Quota refresh timed out. Check your network or proxy settings and try again.',
  'errors.host.MODEL_RATE_LIMITED': 'This source hit a rate limit. Retry later or switch to another source.',
  'errors.host.MODEL_OPENCODE_FREE_LIMIT':
    'OpenCode Zen free usage limit reached. Wait for reset, add an OpenCode API key in Models & Providers, or switch to another provider.',
  'errors.host.MODEL_OPENCODE_FREE_LIMIT_RETRY':
    'OpenCode Zen free usage limit reached (resets in about {retryAfter}). Wait for reset, add an OpenCode API key in Models & Providers, or switch to another provider.',
  'errors.host.MODEL_OPENCODE_REGION_UNAVAILABLE':
    'This OpenCode free model is not available in your region. Choose another model or provider.',
  'errors.host.MODEL_ROUTE_WINDOW_CYCLE': 'The time rules form a loop or exceed eight levels.',
  'errors.host.MODEL_ROUTE_WINDOW_INVALID': 'Check the start time, end time, and destination route.',
  'errors.host.MODEL_ROUTE_WEIGHT_INVALID': 'Weights must be integers from 1 to 1000.',
  'errors.host.MODEL_ROUTE_RESERVE_INVALID': 'Quota reserve must be an integer from 1 to 99, or 0 to disable.',
  'errors.host.MODEL_CONNECTION_DISABLED': 'This source is disabled. Enable it in settings to use it.',
  'errors.host.MODEL_ROUTE_UNAVAILABLE': 'This route is paused or removed. Choose a route in settings.',
  'errors.host.MODEL_SOURCE_INCOMPATIBLE': 'No compatible model is available for this use.',
  'errors.host.MODEL_CREDITS_DISABLED': 'Enable paid credits for this account or wait for included quota to reset.',
  'errors.host.MODEL_EFFORT_UNAVAILABLE': 'Choose a reasoning effort supported by this model.',
  'errors.host.MODEL_CONCURRENCY_LIMIT': 'This source has reached its concurrent run limit.',
  'errors.host.MODEL_ACCOUNT_PAUSED': 'This subscription account is paused for new tasks.',
  'errors.host.MODEL_OAUTH_PORT_OCCUPIED':
    'The local OAuth callback port (56121) is in use. Close conflicting apps and retry.',
  'errors.host.MODEL_PLAN_USAGE_DISABLED':
    'ChatGPT plan usage is disabled for this account. Re-authorize with plan usage enabled.',
  'errors.host.MODEL_ACCOUNT_MISMATCH':
    'Signed in with a different ChatGPT account than the existing registration. Sign out first to switch accounts.',
  'errors.host.MODEL_OAUTH_EXPIRED': 'The sign-in code expired. Start sign-in again to get a new code.',
  'errors.host.MODEL_LOGIN_CANCELLED': 'Sign-in was cancelled.',
  'errors.host.MODEL_PERMISSION_GATE_UNSUPPORTED':
    'This ACP plugin engine does not support per-turn permission gating.',
  'errors.host.MODEL_ACP_PROTOCOL_UNSUPPORTED': 'Only standalone local ACP engines are supported.',
  'errors.host.MODEL_TOOLS_UNVERIFIED': 'Tool calling is not verified or declared for this model/engine.',
  'errors.host.RUN_NEEDS_VERIFICATION':
    'The previous run outcome is uncertain. Verify it before retrying with another source.',
  'errors.host.RUN_NOT_RETRYABLE': 'This run type cannot be retried directly from here.',
  'errors.host.SCHEDULE_NOT_FOUND': 'This schedule rule no longer exists.',
  'errors.host.APP_INTERRUPTED': 'The run was interrupted because TideHand closed or restarted before it finished.',
  'errors.host.RUN_CANCELLED': 'This run was cancelled.',
  'errors.host.MODEL_HANDOFF_REQUIRED': 'Using this source requires approval for this run.',
  'errors.host.MODEL_CONFIRM_CREDENTIALS': 'Enter credentials for the new endpoint, or clear the stored credentials.',
  'errors.host.MODEL_IMPORT_INVALID': 'Choose a valid JSON provider configuration up to 4 MiB.',
  'errors.host.MODEL_IMPORT_EXPIRED': 'The preview expired. Choose the file again.',
  'errors.host.MODEL_PRICE_INVALID': 'Enter a valid price for both input and output.',
  'errors.host.MODEL_SELECTION_REQUIRED': 'Choose an available model in Models & Providers.',
  'errors.host.MODEL_RUNTIME_MISSING': 'The model runtime could not start. Prepare it again in Models & Providers.',
  'errors.host.MODEL_RUNTIME_DOWNLOAD_FAILED':
    'Could not download the model runtime. Check your connection and try again.',
  'errors.host.MODEL_RUNTIME_VERIFICATION_FAILED':
    'The runtime download failed verification. Try downloading it again.',
  'errors.host.MODEL_RUNTIME_DISK_FULL': 'Free up disk space and try again.',
  'errors.host.MODEL_RUNTIME_PLATFORM_UNSUPPORTED':
    'No app-managed runtime is available for this system yet. Install the CLI locally and try again.',
  'errors.host.MODEL_RUNTIME_OVERRIDE_MISSING':
    'This connection’s runtime could not be found. Choose the app-managed version in Models & Providers.',
  'errors.host.MODEL_RUNTIME_CANCELLED': 'Runtime setup was cancelled. You can try again.',
  'errors.host.MCP_SECRET_CONFIRM_REQUIRED':
    'Re-enter the sensitive variables for this changed program, or explicitly clear them.',
  'errors.host.MCP_URL_INVALID': 'Enter a valid HTTPS URL or localhost address.',
  'errors.host.MCP_COMMAND_NOT_FOUND':
    'Could not find this command on your Mac. Install it or choose the executable path directly.',
  'errors.host.MCP_COMMAND_INVALID': 'The local MCP command is invalid or changed. Re-check its path and test again.',
  'errors.host.MCP_START_FAILED': 'Could not start the local MCP command. Check its path, arguments, and permissions.',
  'errors.host.MCP_DISCONNECTED': 'The MCP server closed the connection unexpectedly. Retry or check server logs.',
  'errors.host.MCP_AUTH_REQUIRED': 'This app requires sign-in before connecting.',
  'errors.host.MCP_AUTH_EXPIRED': 'Sign-in expired. Please sign in again.',
  'errors.host.MCP_AUTH_FAILED':
    'The server rejected the current credentials or permissions (403). Check your token or sign in again.',
  'errors.host.MCP_OAUTH_CLIENT_REQUIRED':
    'This server does not support automatic registration. Enter a Client ID in Custom OAuth app.',
  'errors.host.MCP_OAUTH_DISCOVERY_FAILED': 'Could not discover OAuth endpoints for this server.',
  'errors.host.MCP_OAUTH_PKCE_UNSUPPORTED': 'This authorization server does not support PKCE (S256) sign-in.',
  'errors.host.MCP_OAUTH_DENIED': 'Browser authorization was cancelled or declined.',
  'errors.host.MCP_OAUTH_TIMEOUT': 'Authorization timed out. Please try signing in again.',
  'errors.host.MCP_OAUTH_TOKEN_FAILED': 'Could not finish token exchange with the authorization server.',
  'errors.host.MCP_OAUTH_REFRESH_FAILED': 'Could not refresh sign-in credentials. Sign in again to reconnect.',
  'errors.host.MCP_INVALID_SCHEMA_NAMED':
    'Tool "{toolName}" returned an incompatible parameter schema. Check the app logs for details.',
  'errors.host.MCP_INVALID_SCHEMA':
    'The server returned an incompatible tool parameter schema. Check the app logs for details.',
  'errors.host.MCP_SCHEMA_UNSUPPORTED': 'This tool uses an unsupported parameter schema.',
  'errors.host.MCP_INVALID_TOOL_INPUT': 'The tool arguments did not match the server schema.',
  'errors.host.MCP_PROTOCOL_UNSUPPORTED': 'This MCP server uses an unsupported protocol version.',
  'errors.host.MCP_PROTOCOL_ERROR':
    'The MCP server returned a protocol error. Check your account permissions or retry later.',
  'errors.host.MCP_INVALID_FRAME':
    'The server returned an unreadable MCP response. Check the endpoint URL and try again.',
  'errors.host.MCP_FRAME_TOO_LARGE': 'The MCP server response exceeded the 4 MB safety limit.',
  'errors.host.MCP_TIMEOUT': 'Timed out waiting for the MCP server to respond. Check your network and try again.',
  'errors.host.MCP_CONNECTION_FAILED_HTTP':
    'Could not connect to the MCP server (HTTP {status}). Check the address, network, or authorization.',
  'errors.host.MCP_CONNECTION_FAILED': 'Could not reach the MCP server. Check the address and network, then try again.',
  'errors.host.MCP_DIRECTORY_LIMIT': 'This server exposed more tools than TideHand supports.',
  'errors.host.MCP_DIRECTORY_CHANGED': 'The server tool list changed. Run Test connection to refresh it.',
  'errors.host.MCP_DUPLICATE_TOOL_NAMED': 'The server advertised duplicate tool name "{toolName}".',
  'errors.host.MCP_DUPLICATE_TOOL': 'The server advertised duplicate tool names.',
  'errors.host.MCP_INVALID_CURSOR': 'The server returned an invalid pagination cursor while listing tools.',
  'errors.host.MCP_SERVER_CHANGED': 'This app configuration changed during the request. Reload and try again.',
  'errors.host.CHANNEL_CREDENTIAL_REQUIRED': 'Enter the required channel credentials and try again.',
  'errors.host.CHANNEL_INVALID_TOKEN': 'The channel rejected these credentials. Check the App Secret or Bot Token.',
  'errors.host.CHANNEL_CONFLICT':
    'Another client is already polling this bot token. Stop the other instance and reconnect.',
  'errors.host.CHANNEL_NETWORK_ERROR': 'Could not reach the messaging platform. Check your network and try again.',
  'errors.host.CHANNEL_OWNER_REQUIRED': 'Send a direct message to the channel app first to bind the owner.',
  'errors.host.CHANNEL_NOT_CONNECTED': 'This channel is currently disconnected. Reconnect it in Settings.',
  'errors.host.CHANNEL_NOT_FOUND': 'This channel configuration no longer exists.',
  'errors.host.CHANNEL_SECRET_UNAVAILABLE': 'Channel credentials are unavailable. Re-enter them in Settings.',
  'errors.host.FEISHU_QR_REGISTER_FAILED': 'Could not start Feishu QR registration. Check network and retry.',
  'errors.host.WEIXIN_QR_EXPIRED': 'QR code expired. Refresh and scan again with WeChat.',
  'errors.host.WEIXIN_ALREADY_BOUND': 'This WeChat connection is already bound elsewhere. Unbind it first and retry.',
  'errors.host.WEIXIN_VERIFY_BLOCKED': 'Too many verification code attempts. Please try again later.',
  'errors.host.WEIXIN_SESSION_EXPIRED': 'WeChat session expired. Re-scan the QR code to reconnect.',
  'errors.host.WEIXIN_REPLY_WINDOW_EXPIRED':
    'WeChat reply window expired. Send any message in WeChat to reactivate replies.',
  'errors.host.WEIXIN_SEND_REJECTED': 'Message could not be delivered to WeChat due to platform limits.',
  'errors.host.WEIXIN_NETWORK_OFFLINE': 'Unable to reach WeChat right now. Reconnecting automatically…',
  'errors.host.WEIXIN_PROTOCOL_ERROR': 'WeChat returned an unexpected protocol response. Check network and retry.',
  'errors.host.WEIXIN_BAD_RESPONSE': 'WeChat returned an unreadable response. Try refreshing the QR code.',
  'errors.host.WEIXIN_MEDIA_TOO_LARGE': 'WeChat images and files must be 5 MB or smaller.',
  'errors.host.TELEGRAM_MEDIA_TOO_LARGE': 'Telegram photos and files must be 20 MB or smaller to download.',
  'errors.host.BROWSER_NOT_FOUND': 'No supported Chromium browser was found on this device.',
  'errors.host.BROWSER_START_FAILED': 'Could not launch the built-in browser. Retry or check local logs.',
  'errors.host.BROWSER_URL_INVALID': 'Enter a valid http:// or https:// URL.',
  'errors.host.BROWSER_URL_BLOCKED': 'Access to this URL was blocked by browser safety policy.',
  'errors.host.BROWSER_DOMAIN_BLOCKED': 'This domain is not in the browser allowlist.',
  'errors.host.BROWSER_SSRF_BLOCKED': 'Blocked access to a protected internal or metadata address.',
  'errors.host.BROWSER_DISABLED': 'Enable Built-in Browser in Settings → Apps → Local first.',
  'errors.host.BROWSER_PROFILE_NOT_FOUND': 'The selected browser profile no longer exists.',
  'errors.host.BROWSER_PROFILE_LIMIT_REACHED':
    'Maximum number of browser profiles reached. Remove an unused profile first.',
  'errors.host.BROWSER_DEFAULT_PROFILE_IMMUTABLE': 'The default browser profile cannot be deleted or renamed.',
  'errors.host.BROWSER_TAB_NOT_FOUND': 'The target browser tab is closed or no longer available.',
  'errors.host.BROWSER_ELEMENT_NOT_FOUND': 'Could not find the target element on the page.',
  'errors.host.BROWSER_ACTION_FAILED': 'The browser action did not succeed. Retry after refreshing the page.',
  'errors.host.BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED':
    'Interactive browser handoff is unavailable during unattended Flow or scheduled runs.',
  'errors.host.BROWSER_SECRET_TAINT_BLOCKED':
    'Script evaluation is blocked on this page after password or Vault secret entry until the tab navigates away.',
  'errors.host.BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED':
    'Vault secret injection is blocked after running page scripts on this document. Reload the page first or sign in manually.',
  'errors.host.TOOL_APPROVAL_UNATTENDED_BLOCKED':
    'This action requires owner confirmation and was stopped automatically because the run is unattended.',
  'errors.host.BROWSER_HUMAN_TAKEOVER_ACTIVE':
    'Human takeover is active; hand control back to resume browser automation.',
  'errors.host.BROWSER_STALE_REF': 'The page changed since the last snapshot. Take a fresh snapshot and retry.',
  'errors.host.BROWSER_LANE_BUSY': 'This browser profile is busy with another task. Retry shortly.',
  'errors.host.BROWSER_WINDOW_UNAVAILABLE': 'Opening the built-in browser window requires the TideHand desktop app.',
  'errors.host.TERMINAL_PTY_UNAVAILABLE': 'Interactive PTY terminal is unavailable in this runtime.',
  'errors.host.BROWSER_HANDOFF_CANCELLED': 'Browser handoff was cancelled before resuming.',
  'errors.host.BROWSER_SCRIPT_TIMEOUT': 'The browser automation script timed out before finishing.',
  'errors.host.BROWSER_SCRIPT_STEP_LIMIT': 'The browser automation script reached its maximum step limit.',
  'errors.host.BROWSER_SCRIPT_FAILED': 'The browser automation script failed to run.',
  'errors.host.BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED':
    'Blocked a sensitive action inside a batch browser script. Run it interactively with approval instead.',
  'errors.host.BROWSER_COOKIE_SITE_INVALID': 'Enter a single site domain such as x.com or github.com.',
  'errors.host.BROWSER_COOKIE_GOOGLE_REFUSED':
    'Google binds sessions to the original browser. Please sign in directly inside the TideHand Browser window.',
  'errors.host.BROWSER_COOKIE_KEY_DENIED':
    'Could not read the browser key from macOS Keychain. Try pasting exported JSON or cookies.txt instead.',
  'errors.host.BROWSER_COOKIE_PARSE_FAILED':
    'Could not parse cookies. Paste a valid JSON array or Netscape cookies.txt.',
  'errors.host.BROWSER_COOKIE_READ_FAILED': 'Could not read the selected browser profile cookie database.',
  'errors.host.BROWSER_COOKIE_NOTHING_FOUND': 'No active cookies were found for that site.',
  'errors.host.TOOL_RESULT_NOT_FOUND': 'The cached tool output is no longer available for this run.',
  'errors.host.TOOL_NOT_AVAILABLE': 'This tool is not enabled or available in the current environment.',
  'errors.host.WORKSPACE_ACCESS_DENIED': 'Access denied: path is outside the authorized workspace folders.',
  'errors.host.RESOURCE_OUT_OF_SCOPE': 'This resource is outside the permitted scope.',
  'errors.host.RESOURCE_UNREADABLE': 'Could not read this file or resource. Check permissions and try again.',
  'errors.host.RESOURCE_UNWRITABLE': 'Could not write to this file or folder. Check permissions and try again.',
  'errors.host.ALREADY_EXISTS': 'A file or folder with that name already exists.',
  'errors.host.BOT_NOT_FOUND': 'This BOT could not be found.',
  'errors.host.FLOW_NOT_FOUND': 'This Flow could not be found.',
  'errors.host.FLOW_GROUP_NAME_EXISTS': 'A Flow group with this name already exists.',
  'errors.host.FLOW_GROUP_NOT_FOUND': 'This Flow group could not be found.',
  'errors.host.FLOW_GROUP_LIMIT_REACHED': 'Maximum number of Flow groups reached. Delete an unused group first.',
  'errors.host.THEME_NOT_FOUND': 'The selected theme could not be found.',
  'errors.host.VAULT_ENTRY_NOT_FOUND': 'The requested credential entry could not be found in the vault.',
  'errors.host.VAULT_HOST_NOT_ALLOWED': 'This Vault credential is restricted to different HTTPS hostnames.',
  'errors.host.VAULT_SCOPE_NOT_ALLOWED': 'This Vault credential scope cannot be used with the requested tool.',
  'errors.host.VAULT_ACCESS_DENIED': 'This Vault credential is not authorized for the current run or BOT.',
  'errors.host.VAULT_SECRET_STORE_UNAVAILABLE': 'The encrypted Vault secret store is currently unavailable.',
  'errors.host.CONTROL_ACTION_STALE': 'This action has already been applied, undone, or superseded.',
  'errors.host.CONTROL_ACTION_UNSUPPORTED': 'This control action cannot be undone automatically.',
  'errors.host.WEB_SEARCH_NOT_CONFIGURED': 'Web search provider is not configured. Configure it in Settings first.',
  'errors.host.WEB_SEARCH_AUTH_FAILED': 'Web search API key was rejected. Check your credentials in Settings.',
  'errors.host.WEB_SEARCH_RATE_LIMITED': 'Web search hit a rate limit. Try again shortly.',
  'errors.host.WEB_SEARCH_FAILED': 'Web search request failed. Check your network and try again.',
  'errors.host.LOCAL_API_CLIENT_LIMIT': 'Too many authorized local apps. Revoke unused entries first.',
  'errors.host.LOCAL_API_CLIENT_NOT_FOUND': 'This authorization request expired or was already handled.',
  'errors.host.COMPUTER_DISABLED': 'Enable macOS Computer Use in Settings → Apps → Local first.',
  'errors.host.COMPUTER_DRIVER_NOT_INSTALLED': 'Install the open-source cua-driver runtime first.',
  'errors.host.COMPUTER_DRIVER_VERIFICATION_FAILED': 'cua-driver failed SHA-256 verification. Please retry.',
  'errors.host.COMPUTER_DRIVER_INSTALL_FAILED':
    'Could not download cua-driver from GitHub Releases. Check your network and retry.',
  'errors.host.COMPUTER_DRIVER_START_FAILED': 'cua-driver daemon could not start. Check permissions and try again.',
  'errors.host.COMPUTER_UNSUPPORTED': 'Computer Use is only available on macOS.',
  'errors.host.CUA_SCREEN_LOCKED':
    'Desktop automation paused because your screen is locked. Unlock your Mac to continue.',
  'errors.host.CUA_SECURE_INPUT_ACTIVE':
    'Desktop automation paused because a password or secure input field is active.',
  'errors.host.CUA_USER_YIELDED': 'Desktop automation yielded control because manual pointer movement was detected.',
  'errors.host.DICTATION_DOWNLOAD_NETWORK':
    'Could not reach the download server. Check your network or system proxy and try again.',
  'errors.host.DICTATION_DOWNLOAD_TIMEOUT':
    'The download timed out or stalled. Check your connection and try again — already verified files will be reused.',
  'errors.host.DICTATION_DOWNLOAD_UNAVAILABLE':
    'The speech asset server is temporarily unavailable or rate-limited. Try again later or check your network.',
  'errors.host.DICTATION_DOWNLOAD_SOURCE':
    'Download redirect failed security verification. Check your network proxy and try again.',
  'errors.host.DICTATION_ASSET_CORRUPT':
    'The downloaded speech file failed integrity verification and was cleared. Please try downloading again.',
  'errors.host.DICTATION_EXTRACT_FAILED':
    'Could not unpack or verify the offline speech runtime. Ensure enough free disk space and try again.',
  'errors.host.DICTATION_DISK_FULL':
    'Not enough free disk space to save the offline speech model. Free up space and try again.',
  'errors.host.DICTATION_PLATFORM_UNSUPPORTED': 'Local offline dictation is not supported on this platform.',
  'errors.host.DICTATION_DOWNLOAD_CANCELLED': 'Download cancelled.',
  'errors.host.DICTATION_INSTALL_IN_PROGRESS':
    'A voice download is already in progress. Wait for it to finish or cancel it first.',
  'errors.host.DICTATION_DOWNLOAD_FAILED':
    'Could not finish downloading offline speech assets. Check your network or system proxy and try again.',
  'errors.host.DICTATION_LOCAL_NOT_INSTALLED':
    'The selected offline speech model is not downloaded yet. Download it in Voice input settings first.',
  'errors.host.DICTATION_LOCAL_BINARY_MISSING':
    'The local offline speech runtime is missing. Download it again in Voice input settings.',
  'errors.host.DICTATION_LOCAL_INFERENCE_FAILED':
    'Local offline transcription failed. Try again or reinstall the speech model.',
  'errors.host.DICTATION_CLOUD_NOT_CONFIGURED':
    'No cloud transcription service is configured yet. Choose a provider or enter a custom endpoint.',
  'errors.host.DICTATION_INSECURE_ENDPOINT': 'Use an HTTPS URL or localhost address for the speech endpoint.',
  'errors.host.DICTATION_AUDIO_INVALID': 'The recording is empty or exceeds the 5-minute limit. Please record again.',
  'errors.host.TTS_LOCAL_NOT_INSTALLED':
    'The selected local neural TTS model is not downloaded yet. Download it in Voice settings first.',
  'errors.host.TTS_LOCAL_BINARY_MISSING': 'The local TTS runtime is missing. Download it again in Voice settings.',
  'errors.host.TTS_LOCAL_SYNTHESIS_FAILED':
    'Local neural speech synthesis failed. Try again or reinstall the voice model.',
  'errors.host.TTS_CLOUD_NOT_CONFIGURED':
    'No cloud TTS service is configured yet. Choose a provider or enter an API key in Voice settings.',
  'errors.host.TTS_AUTH_FAILED': 'Cloud TTS authentication failed. Check your API key in Voice settings.',
  'errors.host.TTS_RATE_LIMITED': 'Cloud TTS rate limit reached. Please wait a moment and try again.',
  'errors.host.TTS_QUOTA_EXCEEDED': 'Cloud TTS quota exceeded. Check your provider billing or switch engines.',
  'errors.host.TTS_INSECURE_ENDPOINT': 'Use an HTTPS URL or localhost address for the speech endpoint.',
  'errors.host.TTS_RESPONSE_TOO_LARGE': 'The synthesized audio response exceeded the 16 MiB safety limit.',
  'errors.host.TTS_CLOUD_FAILED': 'Cloud speech synthesis failed. Please try again or switch engines.',
  'errors.host.TTS_PLATFORM_UNSUPPORTED': 'Local offline neural TTS is not supported on this platform.',
  'errors.host.TTS_INSTALL_IN_PROGRESS': 'A local TTS download is already in progress.',
  'errors.host.TTS_DOWNLOAD_FAILED': 'Failed to download local TTS files. Check your network and try again.',
  'errors.host.TOOL_PERMISSION_REQUIRED': 'Review the tool grant in Settings before trying again.',
  'errors.host.NOT_FOUND': 'This item is no longer available.',
  'errors.host.RPC_TIMEOUT':
    'Timed out waiting for the remote computer to respond. TideHand is verifying the connection — retry or switch back to This Mac.',
  'errors.host.HOST_OFFLINE': 'The remote computer is temporarily offline or reconnecting.',
  'errors.host.REMOTE_HOST_ACTION_LOCAL_ONLY': 'Not editable over relay/remote mode. Change this on the host computer.',
  'errors.host.REMOTE_PRIVILEGE_REQUIRED':
    'Elevating host privileges or workspace paths requires direct access on the host computer.',
  'errors.host.HOST_REMOTE_ELEVATION_DISABLED':
    'Remote privilege elevation is disabled on the host computer. Enable it in Remote Access settings on the host or make this change locally.',
  'errors.host.HIGH_RISK_CONFIRMATION_REQUIRED':
    'This sensitive action requires explicit confirmation before running on the remote host.',
  'errors.host.HIGH_RISK_LOCKSCREEN_FORBIDDEN':
    'Unlock your device and open TideHand to confirm this high-risk action.',
  'errors.host.ACL_FORBIDDEN': 'Your account does not have permission for this action on the remote host.',
  'errors.host.QUOTA_EXCEEDED': 'Usage quota reached on the remote host. Contact the host owner or try again later.',
  'errors.host.CONVERSATION_NOT_FOUND': 'This conversation is no longer available.',
  'errors.host.GROUP_NOT_FOUND': 'This group chat is no longer available.',
  'errors.host.ATTACHMENT_NOT_FOUND': 'This attachment is no longer available.',
  'errors.host.TRANSFER_NOT_FOUND': 'This file transfer expired or could not be found. Try again.',
  'errors.host.TRANSFER_INCOMPLETE': 'The file transfer did not finish completely. Try again.',
  'errors.host.CHECKSUM_MISMATCH': 'File integrity verification failed during transfer. Try again.',
  'errors.host.E2EE_DECRYPT_FAILED': 'Could not decrypt the remote payload. Reconnect to refresh the session key.',
  'errors.host.HOST_SEAL_KEY_MISSING': 'The remote host encryption key is unavailable. Re-pair or reconnect.',
  'errors.host.ACTION_UNAVAILABLE': 'This operation is temporarily unavailable.',
  'errors.host.ACTION_UNSUPPORTED': 'This operation is unavailable.',
  'errors.host.AVATAR_TOO_LARGE': 'Avatar image exceeds the 128 KB limit. Choose a smaller photo.',
  'errors.host.INVALID_AVATAR_FORMAT': 'Unsupported avatar image format. Use WebP, PNG, or JPEG.',
  'errors.host.UNSUPPORTED_AVATAR_FORMAT': 'Unsupported avatar image format. Use WebP, PNG, or JPEG.',
  'errors.host.AVATAR_NOT_FOUND': 'This custom avatar image is no longer available.',
  'errors.host.WORKSPACE_NOT_BOUND': 'Bind a workspace folder first before reading files from it.',
  'errors.host.LIBRARY_ITEM_NOT_FOUND': 'This library file is no longer available.',
  'errors.host.DANGEROUS_FILE_BLOCKED': 'Direct execution of executable files is blocked for safety.',
  'errors.host.INVALID_MODEL_ENV_VAR':
    'Invalid environment variable. Use uppercase letters, digits, and underscores, provide a value for new variables, and avoid protected system keys.',
  'errors.host.MODEL_TEST_UNAVAILABLE': 'Connection testing is not available for this provider type.',
  'errors.host.MODEL_NODE_VERSION_TOO_OLD':
    'Installed Node.js is too old for DeepSeek Harness. Upgrade local Node.js to v24.9.0 or newer and try again.',
  'errors.host.MODEL_TOOL_LOOP': 'Stopped the turn after repeated identical tool failures to prevent an infinite loop.',
  'errors.host.PINNED_BUDGET_EXCEEDED':
    'Pinned always-on memories reached the 6 KB cap. Unpin another memory first to pin this one.',
  'errors.host.CURATION_UNDO_CONFLICT':
    'Some memories changed or their original conversation was deleted after this tidy. Review conflicts to undo remaining unchanged entries.',
  'errors.host.CURATION_BATCH_NOT_FOUND': 'This memory tidy batch could not be found.',
  'errors.host.CURATION_BATCH_NOT_UNDOABLE': 'This memory tidy batch cannot be undone.',
  'errors.host.MEMORY_SINGLE_ENTRY_TOO_LARGE':
    'This memory is too large to fit into remaining always-on memory space. Keep it in on-demand search or shorten it.',
  'errors.host.MEMORY_RETIRED_USE_RESTORE':
    'Archived memories must be restored from the Archived tab instead of toggled directly.',
  'errors.host.SKILL_EXPORT_EXISTS': 'A skill with this name already exists in ~/.agents/skills.',
  'errors.host.SKILL_SCRIPTS_CONFIRM_REQUIRED':
    'This skill package includes script files and requires confirmation before installation.',
  'errors.host.SKILL_OVERWRITE_REQUIRED':
    'A managed skill with this name already exists. Confirm overwrite before installing.',
  'errors.host.SKILL_MANIFEST_REQUIRED': 'No valid SKILL.md manifest was found in the selected source.',
  'errors.host.SKILL_ARCHIVE_INVALID':
    'The skill archive is invalid or corrupted. Make sure it is a valid ZIP containing SKILL.md.',
  'errors.host.SKILL_FILE_FORBIDDEN': 'This skill package contains a disallowed file or unsafe path and was blocked.',
  'errors.host.SKILL_FILE_FORBIDDEN_PATH':
    'This skill package contains a disallowed file or unsafe path ({path}) and was blocked.',
  'errors.host.SKILL_DOWNLOAD_FAILED':
    'Could not download the remote skill. Check your network connection and try again.',
  'errors.host.SKILL_DOWNLOAD_FAILED_HTTP': 'Remote skill download failed (HTTP {status}). Try again later.',
  'errors.host.SKILL_SOURCE_INVALID':
    'Invalid skill source address. Enter a GitHub repository URL or choose a skill from Online Registry.',
  'errors.host.SKILL_ALREADY_EXISTS': 'A managed skill with this identifier already exists.',
  'errors.host.SKILL_ALREADY_EXISTS_NAMED':
    'A managed skill named "{name}" already exists. Update or remove it before installing again.',
  'errors.host.SKILL_CONTENT_CHANGED':
    'The remote skill package changed after preview. Review the updated contents before installing.',
  'errors.host.RESOURCE_TOO_LARGE': 'The target file or package exceeds the allowed size limit.',
  'errors.host.RESOURCE_TOO_LARGE_LIMIT': 'The target file or package exceeds the {limit} size limit.',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_MANIFEST':
    'SKILL.md is too large ({actual}, limit {limit}). Move lengthy reference docs into companion files.',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_MANIFEST_LIMIT':
    'SKILL.md exceeds the {limit} limit. Move lengthy reference docs into companion files.',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_ARCHIVE': 'This skill package is too large ({actual}, limit {limit}).',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_ARCHIVE_LIMIT': 'This skill package exceeds the {limit} size limit.',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_FILES': 'This skill package contains too many files ({actual}, limit {limit}).',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_FILES_LIMIT': 'This skill package exceeds the maximum limit of {limit} files.',
  'errors.host.RESOURCE_TOO_LARGE_SKILL_SINGLE_FILE':
    'File "{path}" inside the skill package exceeds the {limit} single-file limit.',
  'errors.host.WORKTREE_LOCKED':
    'This Git worktree is locked by another process or lock file. Unlock it or enable force removal.',
  'errors.host.GIT_INDEX_LOCKED':
    'Git index is currently locked (index.lock). Wait for other Git operations to finish or clear stale lock files.',
  'errors.host.GIT_HEAD_LOCKED':
    'Git HEAD is currently locked (HEAD.lock). Wait for other Git operations to finish or clear stale lock files.',
  'errors.host.MACOS_HEADLESS_CHROME_BLOCKED':
    'Running desktop Chrome in headless mode from shell is blocked on macOS to prevent focus disruption. Use built-in preview, PDF, or browser tools instead.',
  'errors.host.MODEL_IMAGES_UNSUPPORTED':
    'The selected model does not support image input. Switch to a vision-capable model and try again.',
  'errors.host.CHANNEL_MEDIA_UNSUPPORTED': 'This external IM channel does not support outbound file or image delivery.',
  'errors.host.OS_PERMISSION_REQUIRED':
    'macOS system permission is required for this action. Grant access in System Settings, then retry.',
  'errors.host.CORRUPT_IMAGE_DATA': 'The image file appears corrupted or incomplete and cannot be decoded.',
  'errors.host.PREVIEW_UNSUPPORTED_MIME': 'Inline preview is not supported for this file type.',
  'errors.host.INVALID_RELAY_PIN':
    'Invalid relay certificate fingerprint. Re-copy the setup link or re-test the relay.',
  'errors.host.RELAY_TLS_PIN_MISMATCH':
    'Relay TLS certificate fingerprint does not match the trusted pin. Verify the server certificate before reconnecting.',
  'errors.host.REGISTER_SECRET_REQUIRED':
    'This relay requires an access secret to register a new host. Enter the secret and try again.',
  'errors.host.REGISTER_SECRET_INVALID': 'The relay rejected the access secret. Check the secret and try again.',
  'errors.host.PINNED_TRANSPORT_UNAVAILABLE':
    'Self-signed IP:port relays require an updated mobile app build. Update TideHand Mobile and try again.',
  'errors.host.APP_LOCKED': 'TideHand is locked. Unlock the app to continue.',
  'errors.host.APP_LOCK_INVALID_PASSCODE': 'Incorrect passcode. Please try again.',
  'errors.host.APP_LOCK_RATE_LIMITED':
    'Too many failed passcode attempts. Wait for the lockout timer before trying again.',
  'errors.host.APP_LOCK_CREDENTIAL_REQUIRED':
    'Configure a local passcode or system authentication before enabling App Lock.',
  'errors.host.APP_LOCK_PASSCODE_POLICY': 'Passcode must be between 6 and 128 characters.',
  'errors.host.APP_LOCK_NO_PASSCODE': 'No local passcode is configured.',
  'errors.host.APP_LOCK_SYSTEM_AUTH_UNAVAILABLE': 'System authentication is unavailable on this device.',
  'errors.host.FLOW_MAP_WORKSPACE_REQUIRED':
    'Bind a workspace or project folder to this Flow before running a Batch Map file match step.',
  'errors.host.FLOW_MAP_LIMIT_EXCEEDED':
    'Batch Map matched more items than the allowed limit. Narrow the file pattern or increase Max items (up to 50).',
  'errors.host.FLOW_MAP_INPUT_NOT_ARRAY':
    'Batch Map expected a JSON array from the upstream step, but received non-array output.',
  'errors.host.FLOW_MAP_ITEM_FAILED': 'One or more items failed during Batch Map execution.',
  'errors.host.PRIVACY_ISOLATED_PROJECT':
    'This action is blocked inside a privacy-isolated project to prevent cross-context leakage.',
  'errors.host.PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED':
    'This project has privacy isolation enabled. Confirm explicitly before granting remote member access.',
  'errors.host.PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES':
    'This project is currently shared with other members. Confirm revoking existing shares to enable privacy isolation.',
  'errors.host.BACKUP_INSUFFICIENT_SPACE':
    'Not enough free disk space on the target drive to complete this backup operation.',
  'errors.host.BACKUP_DIR_UNAVAILABLE':
    'The configured backup folder is currently unavailable. Reconnect the drive or reset to the default location.',
  'errors.host.BACKUP_PATH_INVALID': 'Please choose a valid local folder (symlinks and files are not allowed).',
  'errors.host.BACKUP_PATH_OVERLAPS_DATA':
    'The backup folder cannot overlap TideHand’s data directory or user assets folder.',
  'errors.host.BACKUP_PATH_SYSTEM_DIR': 'System folders and your home root cannot be used directly as a backup folder.',
  'errors.host.BACKUP_PATH_NOT_WRITABLE': 'TideHand does not have write permission for the selected backup folder.',
  'errors.host.BACKUP_PATH_NOT_AUTHORIZED': 'Please select the backup folder again using the system folder picker.',
  'errors.host.BACKUP_CORRUPT': 'This backup snapshot failed integrity verification and cannot be restored safely.',
  'errors.host.BACKUP_NOT_FOUND': 'The selected backup snapshot could not be found.',
  'errors.host.INVALID_BACKUP_ID': 'Invalid backup snapshot identifier.',
  'errors.host.BACKUP_FAILED': 'Could not create the backup snapshot. Check disk space and permissions, then retry.',
  'errors.host.RESTORE_FAILED': 'Could not restore the selected backup snapshot.',
  'errors.host.DELETE_FAILED': 'Could not delete the selected backup snapshot.',
  'errors.host.RECLAIM_INSUFFICIENT_SPACE':
    'Not enough free disk space to compact the database safely. Free up disk space and try again.',
  'errors.host.RECLAIM_FAILED': 'Could not compact the database right now. Try again when active tasks finish.',
  'errors.host.MIGRATION_PASSPHRASE_TOO_SHORT': 'Passphrase must be at least 8 characters.',
  'errors.host.MIGRATION_PASSPHRASE_REQUIRED': 'Enter the passphrase used when exporting this migration archive.',
  'errors.host.MIGRATION_INVALID_PASSPHRASE': 'Incorrect passphrase or corrupted encrypted archive. Please try again.',
  'errors.host.MIGRATION_FILE_NOT_FOUND': 'The selected migration archive file could not be found.',
  'errors.host.MIGRATION_INVALID_ARCHIVE': 'This file is not a valid TideHand migration archive (.thbackup).',
  'errors.host.MIGRATION_UNSUPPORTED_FORMAT': 'This migration archive uses an unsupported format version.',
  'errors.host.MIGRATION_NEWER_SCHEMA':
    'This migration archive was created by a newer version of TideHand. Update TideHand first, then import again.',
  'errors.host.MIGRATION_UNSAFE_ARCHIVE': 'Blocked an unsafe archive containing invalid paths or symbolic links.',
  'errors.host.MIGRATION_CORRUPT': 'The migration archive failed checksum or database integrity verification.',
  'errors.host.MIGRATION_PATH_NOT_AUTHORIZED': 'Please choose the migration archive again using the file picker.',
  'errors.host.MIGRATION_EXPORT_FAILED': 'Could not export the workspace migration archive.',
  'errors.host.MIGRATION_IMPORT_FAILED': 'Could not import the workspace migration archive.',
  'errors.turn.openSystemSettings': 'Open System Settings',
  'errors.turn.macPermissionHint':
    'Enable {target} access for TideHand in macOS System Settings on your Mac, then retry.',
});
