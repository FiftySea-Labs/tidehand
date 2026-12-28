import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { translateForMain } from '@tidehand/i18n/main';
import { BrowserWindow, clipboard, dialog, nativeTheme, net, session, shell } from 'electron';
import { strToU8, zipSync } from 'fflate';
import { formatVersionWithCommit, normalizeGitCommit, UNKNOWN_GIT_COMMIT } from '../../shared/build-info';
import { compareSemver } from '../../shared/update-policy';
import { redactText } from '../diagnostics/redact';
import { listMigrationBackups, type MigrationBackupInfo, restoreFromBackup } from '../storage/backup';

const RECOVERY_PARTITION = 'tidehand-start-recovery';
const ACTION_ORIGIN = 'https://tidehand-recovery.invalid';

export type RecoveryChoice = 'retry' | 'quit';

export interface StartupRecoveryOptions {
  root: string;
  logsDir: string;
  appVersion: string;
  gitCommit?: string;
  language: 'en' | 'zh-CN';
  errorCode: string;
  errorMessage: string;
  consecutiveFailures: number;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface RecoveryReleaseCheckResult {
  status: 'available' | 'up_to_date' | 'failed';
  latestVersion?: string;
  releaseUrl?: string;
}

const RECOVERY_RELEASE_API = 'https://api.github.com/repos/FiftySea-Labs/tidehand/releases/latest';

/**
 * Checks GitHub latest release in read-only mode (6s bounded timeout) so a user
 * trapped in a startup crash loop can discover and download a hotfix release.
 */
export async function checkRecoveryLatestRelease(
  currentVersion: string,
  fetchImpl: typeof fetch = (input, init) => (net?.fetch ? net.fetch(input as string, init) : fetch(input, init)),
): Promise<RecoveryReleaseCheckResult> {
  try {
    const res = await fetchImpl(RECOVERY_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TideHand-Recovery' },
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return { status: 'failed' };
    const payload = (await res.json()) as { tag_name?: unknown; html_url?: unknown };
    const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim().replace(/^v/u, '') : '';
    const htmlUrl = typeof payload.html_url === 'string' ? payload.html_url.trim() : '';
    if (!rawTag) return { status: 'failed' };
    const safeUrl = htmlUrl.startsWith('https://github.com/FiftySea-Labs/tidehand/releases/')
      ? htmlUrl
      : 'https://github.com/FiftySea-Labs/tidehand/releases/latest';
    if (compareSemver(rawTag, currentVersion) > 0) {
      return { status: 'available', latestVersion: rawTag, releaseUrl: safeUrl };
    }
    return { status: 'up_to_date', latestVersion: rawTag, releaseUrl: safeUrl };
  } catch {
    return { status: 'failed' };
  }
}

/**
 * Builds a concise, redacted plain-text startup summary (metadata + up to 100
 * recent log lines) suitable for one-click clipboard copy during startup recovery.
 */
export function buildRedactedStartupSummary(options: StartupRecoveryOptions): string {
  const lines: string[] = [
    `TideHand Startup Recovery Summary`,
    `Version: ${formatVersionWithCommit({ appVersion: options.appVersion, gitCommit: options.gitCommit })}`,
    `Platform: ${process.platform} (${process.arch})`,
    `Error: ${options.errorCode}`,
    `Failures: ${options.consecutiveFailures}`,
    `Message: ${redactText(options.errorMessage).slice(0, 600)}`,
  ];

  if (existsSync(options.logsDir)) {
    const latestLog = readdirSync(options.logsDir)
      .filter((name) => name.endsWith('.ndjson') || name.endsWith('.log'))
      .map((name) => ({ name, path: join(options.logsDir, name) }))
      .filter((item) => {
        try {
          return statSync(item.path).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs)[0];

    if (latestLog) {
      try {
        const raw = readFileSync(latestLog.path, 'utf8');
        const tailLines = raw.split(/\r?\n/u).slice(-100).join('\n');
        lines.push('', `--- Recent log (${latestLog.name}) ---`, redactText(tailLines));
      } catch {
        // Ignore unreadable log file.
      }
    }
  }

  return lines.join('\n');
}

/** Builds a self-contained, zero-network Stone-themed recovery HTML page. */
export function buildRecoveryHtml(params: {
  language: 'en' | 'zh-CN';
  dark: boolean;
  appVersion: string;
  gitCommit?: string;
  errorCode: string;
  errorMessage: string;
  consecutiveFailures: number;
  latestBackup?: MigrationBackupInfo;
  availableRelease?: { version: string; url: string };
  notice?: string;
}): string {
  const t = translateForMain(params.language);
  const bg = params.dark ? '#1c1b1a' : '#f5f3f0';
  const surface = params.dark ? '#242321' : '#ffffff';
  const text = params.dark ? '#f2f0ed' : '#181818';
  const muted = params.dark ? '#a5a09a' : '#6a6a6a';
  const border = params.dark ? '#353330' : '#e6e2dc';
  const accent = '#d96b43';

  const isNewerDb = params.errorCode === 'STORAGE_NEWER_VERSION';
  const title = isNewerDb ? t('main.recovery.newerDbTitle') : t('main.recovery.couldNotStartTitle');
  const subtitle = isNewerDb ? t('main.recovery.newerDbSubtitle') : t('main.recovery.couldNotStartSubtitle');

  const backupButton = params.latestBackup
    ? `<a class="btn" href="${ACTION_ORIGIN}/restore">${escapeHtml(
        t('main.recovery.restoreBackupButton', { version: params.latestBackup.version }),
      )}</a>`
    : '';

  const releaseButton = params.availableRelease
    ? `<a class="btn primary" href="${ACTION_ORIGIN}/open-release">${escapeHtml(
        t('main.recovery.openRelease', { version: params.availableRelease.version }),
      )}</a>`
    : `<a class="btn" href="${ACTION_ORIGIN}/check-update">${escapeHtml(t('main.recovery.checkUpdate'))}</a>`;

  const noticeBlock = params.notice ? `<p class="notice">${escapeHtml(params.notice)}</p>` : '';

  return `<!doctype html>
<html lang="${params.language}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" />
<title>${escapeHtml(title)}</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 36px; background: ${bg}; color: ${text};
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    font-size: 14px; line-height: 1.55;
  }
  .panel {
    background: ${surface}; border: 1px solid ${border}; border-radius: 20px;
    padding: 28px; max-width: 480px; margin: 0 auto;
  }
  h1 { margin: 0 0 12px; font-size: 18px; font-weight: 600; }
  p { margin: 0 0 16px; color: ${muted}; }
  .meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
    color: ${muted}; padding: 12px 14px; border: 1px solid ${border};
    border-radius: 10px; margin-bottom: 20px; word-break: break-word;
  }
  .notice {
    color: ${text}; padding: 10px 12px; border: 1px solid ${border};
    border-radius: 10px; margin-bottom: 16px;
  }
  .actions { display: flex; flex-direction: column; gap: 10px; }
  .btn {
    display: block; text-align: center; text-decoration: none; font-weight: 500;
    padding: 10px 16px; border-radius: 10px; border: 1px solid ${border};
    color: ${text}; background: transparent;
  }
  .btn.primary { background: ${accent}; border-color: ${accent}; color: #ffffff; }
</style>
</head>
<body>
  <main class="panel">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
    <div class="meta">
      <div>${escapeHtml(t('main.recovery.errorLabel'))}: ${escapeHtml(params.errorCode)}</div>
      <div>${escapeHtml(t('main.recovery.versionLabel'))}: ${escapeHtml(formatVersionWithCommit({ appVersion: params.appVersion, gitCommit: params.gitCommit }))} · ${escapeHtml(t('main.recovery.failuresLabel'))}: ${params.consecutiveFailures}</div>
      <div>${escapeHtml(redactText(params.errorMessage).slice(0, 240))}</div>
    </div>
    ${noticeBlock}
    <div class="actions">
      <a class="btn primary" href="${ACTION_ORIGIN}/retry">${escapeHtml(t('main.recovery.retryLaunch'))}</a>
      ${releaseButton}
      ${backupButton}
      <a class="btn" href="${ACTION_ORIGIN}/copy-summary">${escapeHtml(t('main.recovery.copySummary'))}</a>
      <a class="btn" href="${ACTION_ORIGIN}/export-diagnostics">${escapeHtml(t('main.recovery.exportDiagnostics'))}</a>
      <a class="btn" href="${ACTION_ORIGIN}/open-data">${escapeHtml(t('main.recovery.openDataFolder'))}</a>
      <a class="btn" href="${ACTION_ORIGIN}/quit">${escapeHtml(t('main.recovery.quit'))}</a>
    </div>
  </main>
</body>
</html>`;
}

/** Creates a minimal sanitized ZIP containing startup error metadata and recent logs. */
export function buildStartupDiagnosticsZip(options: StartupRecoveryOptions): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'startup-failure.json': strToU8(
      `${JSON.stringify(
        {
          appVersion: options.appVersion,
          gitCommit: normalizeGitCommit(options.gitCommit) ?? UNKNOWN_GIT_COMMIT,
          platform: process.platform,
          arch: process.arch,
          errorCode: options.errorCode,
          errorMessage: redactText(options.errorMessage),
          consecutiveFailures: options.consecutiveFailures,
          exportedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    ),
  };

  if (existsSync(options.logsDir)) {
    const entries = readdirSync(options.logsDir)
      .filter((name) => name.endsWith('.ndjson') || name.endsWith('.log'))
      .map((name) => ({ name, path: join(options.logsDir, name) }))
      .filter((item) => {
        try {
          return statSync(item.path).isFile();
        } catch {
          return false;
        }
      })
      .sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs)
      .slice(0, 4);

    for (const entry of entries) {
      try {
        const raw = readFileSync(entry.path, 'utf8');
        const tail = raw.length > 256_000 ? raw.slice(-256_000) : raw;
        files[`logs/${entry.name}`] = strToU8(redactText(tail));
      } catch {
        // Ignore unreadable log files during emergency export.
      }
    }
  }

  return zipSync(files, { level: 6 });
}

/**
 * Opens an isolated, zero-network recovery window when workspace startup fails or
 * enters a crash loop. Resolves with the user's decision ('retry' or 'quit').
 */
export function openStartupRecoveryWindow(options: StartupRecoveryOptions): Promise<RecoveryChoice> {
  return new Promise<RecoveryChoice>((resolve) => {
    const t = translateForMain(options.language);
    const recoverySession = session.fromPartition(RECOVERY_PARTITION);
    recoverySession.setPermissionCheckHandler(() => false);
    recoverySession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    recoverySession.webRequest.onBeforeRequest((details, cb) => {
      cb({ cancel: !details.url.startsWith('data:') });
    });

    const win = new BrowserWindow({
      width: 560,
      height: 540,
      minWidth: 440,
      minHeight: 420,
      center: true,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1b1a' : '#f5f3f0',
      webPreferences: {
        session: recoverySession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });

    let settled = false;
    let availableRelease: { version: string; url: string } | undefined;
    const settle = (choice: RecoveryChoice) => {
      if (settled) return;
      settled = true;
      if (!win.isDestroyed()) win.close();
      resolve(choice);
    };

    const render = (notice?: string) => {
      const backups = listMigrationBackups(options.root, { includeFallbackDefault: true });
      const html = buildRecoveryHtml({
        language: options.language,
        dark: nativeTheme.shouldUseDarkColors,
        appVersion: options.appVersion,
        gitCommit: options.gitCommit,
        errorCode: options.errorCode,
        errorMessage: options.errorMessage,
        consecutiveFailures: options.consecutiveFailures,
        latestBackup: backups[0],
        availableRelease,
        notice,
      });
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    };

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      if (!settled) {
        settled = true;
        resolve('quit');
      }
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      event.preventDefault();
      if (!targetUrl.startsWith(`${ACTION_ORIGIN}/`)) return;
      const action = targetUrl.slice(ACTION_ORIGIN.length + 1);

      if (action === 'retry') {
        settle('retry');
        return;
      }
      if (action === 'quit') {
        settle('quit');
        return;
      }
      if (action === 'open-data') {
        void shell.openPath(options.root);
        return;
      }
      if (action === 'copy-summary') {
        try {
          clipboard.writeText(buildRedactedStartupSummary(options));
          render(t('main.recovery.noticeCopied'));
        } catch {
          render(t('main.recovery.noticeCopyFailed'));
        }
        return;
      }
      if (action === 'check-update') {
        render(t('main.recovery.noticeUpdateChecking'));
        void checkRecoveryLatestRelease(options.appVersion)
          .then((res) => {
            if (res.status === 'available' && res.latestVersion && res.releaseUrl) {
              availableRelease = { version: res.latestVersion, url: res.releaseUrl };
              render(t('main.recovery.noticeUpdateAvailable', { version: res.latestVersion }));
            } else if (res.status === 'up_to_date') {
              render(t('main.recovery.noticeUpdateUpToDate', { version: res.latestVersion ?? options.appVersion }));
            } else {
              render(t('main.recovery.noticeUpdateFailed'));
            }
          })
          .catch(() => {
            render(t('main.recovery.noticeUpdateFailed'));
          });
        return;
      }
      if (action === 'open-release' && availableRelease) {
        void shell.openExternal(availableRelease.url);
        return;
      }
      if (action === 'export-diagnostics') {
        void (async () => {
          const bytes = buildStartupDiagnosticsZip(options);
          const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const saved = await dialog.showSaveDialog(win, {
            defaultPath: `TideHand-startup-diag-${stamp}.zip`,
            filters: [{ name: t('main.dialog.zipArchiveFilter'), extensions: ['zip'] }],
          });
          if (!saved.canceled && saved.filePath) {
            await writeFile(saved.filePath, bytes, { mode: 0o600 });
            shell.showItemInFolder(saved.filePath);
            render(t('main.recovery.noticeExported'));
          }
        })().catch(() => {
          render(t('main.recovery.noticeExportFailed'));
        });
        return;
      }
      if (action === 'restore') {
        const backups = listMigrationBackups(options.root, { includeFallbackDefault: true });
        const latest = backups[0];
        if (!latest) {
          render(t('main.recovery.noticeNoBackup'));
          return;
        }
        try {
          restoreFromBackup(options.root, latest.id);
          render(t('main.recovery.noticeRestored', { version: latest.version }));
        } catch {
          render(t('main.recovery.noticeRestoreFailed'));
        }
      }
    });

    render();
  });
}
