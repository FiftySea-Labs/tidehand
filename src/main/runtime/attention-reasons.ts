import type { LocalizedText } from '@tidehand/remote-protocol';
import type { Data } from '../../shared/host';

function loc(key: string, fallback: string, params?: Record<string, string | number>): LocalizedText {
  return params ? { key, params, fallback } : { key, fallback };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Maps known host approval/guard reason codes into localized presentation copy.
 */
export function mapAttentionReasonCode(code: string | undefined, chatType?: string): LocalizedText | undefined {
  switch (code) {
    case 'SHELL_DANGEROUS_COMMAND_REVIEW':
      return loc(
        'attention.reason.shellDangerous',
        'Command matches high-risk patterns. Review carefully before allowing.',
      );
    case 'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME':
      return loc(
        'attention.reason.sensitiveCredentialPrompt',
        'Touches a sensitive credential path (.env, .ssh, .aws, or CLI auth). Requires explicit confirmation each time.',
      );
    case 'ENV_DUMP_CONFIRM':
      return loc(
        'attention.reason.envDumpConfirm',
        'Dumps full process environment variables and may expose injected tokens. Requires explicit confirmation each time.',
      );
    case 'SHELL_PROJECT_CONFIG_WRITE':
      return loc(
        'attention.reason.shellProjectConfigWrite',
        'This command writes to project.json and may change project settings.',
      );
    case 'SHELL_PROJECT_WRITE':
      return loc('attention.reason.shellProjectWrite', 'This command writes to protected project data.');
    case 'SHELL_PROJECT_DELETE':
      return loc('attention.reason.shellProjectDelete', 'This command may delete protected project data.');
    case 'SHELL_PROJECT_IMMUTABLE_WRITE':
      return loc(
        'attention.reason.shellProjectImmutableWrite',
        'This command may modify an AI read-only source directory in the project.',
      );
    case 'SHELL_PROJECT_IMMUTABLE_DELETE':
      return loc(
        'attention.reason.shellProjectImmutableDelete',
        'This command may delete original files inside an AI read-only source directory.',
      );
    case 'SHELL_PROJECT_MEMORY':
      return loc(
        'attention.reason.shellProjectMemory',
        'This command accesses protected project memory. Review the full command.',
      );
    case 'SHELL_PROJECT_METADATA_READ':
      return loc(
        'attention.reason.shellProjectMetadataRead',
        'This command reads protected project metadata (.tidehand).',
      );
    case 'SHELL_PROJECT_METADATA':
      return loc(
        'attention.reason.shellProjectMetadata',
        'This command accesses protected project files and may modify them.',
      );
    case 'SHELL_CREDENTIAL_PATH':
      return loc('attention.reason.shellCredentialPath', 'This command references a credential path.');
    case 'SHELL_PROTECTED_WORKSPACE_PATH':
      return loc('attention.reason.shellProtectedWorkspacePath', 'This command references a protected workspace path.');
    case 'SHELL_NETWORK_INTENT':
      return loc('attention.reason.shellNetworkIntent', 'This command may contact a network service.');
    case 'SHELL_NETWORK_ACCESS_REVIEW':
      return loc('attention.reason.shellNetwork', 'Requests external network access during command execution.');
    case 'SHELL_VAULT_ENV_REVIEW':
      return loc(
        'attention.reason.shellVaultEnv',
        'Injects encrypted Vault credentials into the command environment (in-memory only).',
      );
    case 'VAULT_HTTP_INJECTION_REVIEW':
      return loc(
        'attention.reason.vaultHttpInjection',
        'Injects encrypted Vault credentials into HTTPS request headers for this target host.',
      );
    case 'HTTP_MUTATING_REQUEST_REVIEW':
      return loc('attention.reason.httpMutatingRequest', 'Sends a write/mutating HTTP request to an external API.');
    case 'SHELL_UNSANDBOXED_REVIEW':
      return loc('attention.reason.shellUnsandboxed', 'Runs outside workspace sandbox isolation.');
    case 'GROUP_CHAT_MUTATION_APPROVAL':
      return loc(
        'attention.reason.groupChatMutation',
        'Triggered from a group chat. Host owner confirmation is required.',
      );
    case 'GROUP_GUEST_LANE_APPROVAL':
      return loc(
        'attention.reason.groupGuestLane',
        'Triggered from a shared group guest lane. Full access is disabled for non-owner runs.',
      );
    case 'GROUP_NON_OWNER_SESSION_APPROVAL':
      return loc(
        'attention.reason.groupNonOwnerSession',
        'This group session was created by another member, so Full access inheritance is disabled.',
      );
    case 'GROUP_INACTIVE_SESSION_APPROVAL':
      return loc(
        'attention.reason.groupInactiveSession',
        'This group chat or session is archived or inactive, so Full access inheritance is disabled.',
      );
    case 'OAUTH_AUTHORIZE_PAGE':
      return loc('attention.reason.oauthPage', 'Target page is an OAuth sign-in or authorization page.');
    case 'LOCALHOST_ACCESS_REVIEW':
      return loc('attention.reason.localhostAccess', 'Requests access to a local service on this machine (localhost).');
    case 'PRIVATE_NETWORK_REVIEW':
      return loc('attention.reason.privateNetwork', 'Requests access to an internal or private network address.');
    case 'PASSWORD_FIELD':
      return loc(
        'attention.reason.passwordField',
        'Target field is a password input. Verify the domain before proceeding.',
      );
    case 'BROWSER_EVAL_PASSWORD_ACCESS':
      return loc(
        'attention.reason.browserEvalPasswordAccess',
        'Script references password inputs, cookies, or credential data. Review the domain and script carefully.',
      );
    case 'BROWSER_EVAL_PAYMENT_ACCESS':
      return loc(
        'attention.reason.browserEvalPaymentAccess',
        'Script references payment or card fields. Review the domain and script carefully.',
      );
    case 'BROWSER_EVAL_PAYMENT_PAGE':
      return loc(
        'attention.reason.browserEvalPaymentPage',
        'Current page is a payment or checkout page. Running custom scripts requires explicit confirmation.',
      );
    case 'PAYMENT_FIELD':
      return loc('attention.reason.paymentField', 'Target field involves payment or billing details.');
    case 'SENSITIVE_LINK':
      return loc('attention.reason.sensitiveLink', 'Target link triggers a sensitive account or security action.');
    case 'PAYMENT_ACTION':
      return loc('attention.reason.paymentAction', 'Action may initiate a payment or financial transaction.');
    case 'DELETE_ACTION':
      return loc('attention.reason.deleteAction', 'Action may permanently delete data on the target site.');
    case 'BROWSER_FILE_UPLOAD':
      return loc('attention.reason.browserUpload', 'Uploads a local file from your computer to a website.');
    case 'VAULT_SECRET_FILL':
      return loc('attention.reason.vaultSecretFill', 'Fills an encrypted credential from your vault into this page.');
    case 'BROWSER_SCRIPT_REVIEW':
      return loc('attention.reason.browserScript', 'Executes custom JavaScript inside the browser page.');
    case 'SENSITIVE_DESKTOP_APP':
      return loc(
        'attention.reason.sensitiveDesktopApp',
        'Target desktop app is sensitive (credentials, terminal, or system settings).',
      );
    case 'FLOW_DELETE_CONFIRMATION':
      return loc('attention.reason.flowDelete', 'Permanently deletes this Flow definition and its configuration.');
    case 'FLOW_UPDATE_CONFIRMATION':
      return loc('attention.reason.flowUpdate', 'Modifies the steps or configuration of an existing Flow.');
    case 'BOT_CREATE_HIGH_PRIVILEGE':
      return loc('attention.reason.botHighPrivilege', 'Creates a BOT with elevated execution permissions.');
    case 'BOT_PERMISSION_WIDEN_CONFIRMATION':
      return loc('attention.reason.botPermissionWiden', 'Widens this BOT permission policy or execution capabilities.');
    case 'BOT_ARCHIVE_CONFIRMATION':
      return loc('attention.reason.botArchive', 'Archives this BOT and stops its active routines.');
    case 'SCHEDULE_DELETE_CONFIRMATION':
      return loc('attention.reason.scheduleDelete', 'Permanently deletes this scheduled task.');
    case 'EXTERNAL_CHANNEL_SEND_CONFIRMATION':
      return chatType === 'group'
        ? loc('attention.reason.externalChannelGroup', 'Sends a message to an external group visible to all members.')
        : loc('attention.reason.externalChannelDm', 'Sends an outbound message to an external chat recipient.');
    case 'SSH_REMOTE_EXECUTION_CONFIRMATION':
      return loc('attention.reason.sshExec', 'Executes a command on a remote SSH server.');
    case 'ANDROID_DEVICE_ACTION_CONFIRMATION':
      return loc('attention.reason.androidAct', 'Performs a direct control action on a connected Android device.');
    case 'SKILL_EXTERNAL_LOCAL_INSTALL':
      return loc(
        'attention.reason.skillExternalLocalInstall',
        'Installs a local Skill from outside the bound workspace into TideHand managed storage.',
      );
    default: {
      if (code) {
        const targetedMatch = /^Approving unlocks write access to targeted Skill\/BOT directory:\s*(.+?)\.?$/u.exec(
          code,
        );
        if (targetedMatch?.[1]) {
          return loc(
            'attention.reason.shellTargetedWriteUnlock',
            'Approving unlocks write access to targeted Skill/BOT directory: {dirs}.',
            { dirs: targetedMatch[1].trim() },
          );
        }
      }
      return undefined;
    }
  }
}

/**
 * Resolves localized fallback or escalation notices produced by Stage 2 AI Auto-Review
 * so both Desktop and Mobile approval cards explain clearly why confirmation is needed.
 */
export function resolveAutoReviewAttentionReason(details: Data): LocalizedText | undefined {
  const unavailable = asString(details.autoReviewUnavailableReason);
  if (unavailable === 'no_available_model') {
    return loc(
      'attention.reason.autoReviewNoModel',
      'No auxiliary model is configured for auto-review, so this action needs your confirmation.',
    );
  }
  if (unavailable === 'quota_exhausted') {
    return loc(
      'attention.reason.autoReviewQuotaExhausted',
      'The auxiliary review model exhausted its quota, so this action needs your confirmation.',
    );
  }
  if (unavailable === 'unavailable') {
    return loc(
      'attention.reason.autoReviewUnavailable',
      'Automatic review could not finish in time, so this action needs your confirmation.',
    );
  }
  const autoReviewReason = asString(details.autoReviewReason);
  if (autoReviewReason) {
    return loc('attention.reason.autoReviewAsk', 'Auto-review: {reason}', {
      reason: autoReviewReason,
    });
  }
  return undefined;
}
