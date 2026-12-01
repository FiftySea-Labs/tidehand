import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserWindow, dialog, nativeTheme, session, shell } from 'electron';
import { strToU8, zipSync } from 'fflate';
import { listMigrationBackups, restoreFromBackup, type MigrationBackupInfo } from '../storage/backup';
import { redactText } from '../diagnostics/redact';
import { formatVersionWithCommit, normalizeGitCommit, UNKNOWN_GIT_COMMIT } from '../../shared/build-info';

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
  notice?: string;
}): string {
  const zh = params.language === 'zh-CN';
  const bg = params.dark ? '#1c1b1a' : '#f5f3f0';
  const surface = params.dark ? '#242321' : '#ffffff';
  const text = params.dark ? '#f2f0ed' : '#181818';
  const muted = params.dark ? '#a5a09a' : '#6a6a6a';
  const border = params.dark ? '#353330' : '#e6e2dc';
  const accent = '#d96b43';

  const isNewerDb = params.errorCode === 'STORAGE_NEWER_VERSION';
  const title = zh
    ? isNewerDb
      ? '工作区数据来自更新版本的搭把手'
      : '搭把手未能正常启动'
    : isNewerDb
      ? 'Workspace was created by a newer TideHand'
      : 'TideHand could not start';
  const subtitle = zh
    ? isNewerDb
      ? '当前安装包无法直接读取较新版本的本地数据库。你可以升级到最新版本，或从升级前的自动备份回退（当前文件会完整保留）。'
      : '本地存储初始化失败或连续启动中断。你可以重试启动、导出脱敏启动诊断，或从最近的备份恢复。'
    : isNewerDb
      ? 'This version cannot open a database written by a newer release. Upgrade TideHand or restore a pre-migration backup (your current files are preserved).'
      : 'Local storage failed to initialize or startup failed repeatedly. You can retry, export sanitized diagnostics, or restore a recent backup.';

  const backupButton = params.latestBackup
    ? `<a class="btn" href="${ACTION_ORIGIN}/restore">${escapeHtml(
        zh
          ? `从备份恢复（schema v${params.latestBackup.version}）`
          : `Restore backup (schema v${params.latestBackup.version})`,
      )}</a>`
    : '';

  const noticeBlock = params.notice ? `<p class="notice">${escapeHtml(params.notice)}</p>` : '';

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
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
      <div>${escapeHtml(zh ? '错误码' : 'Error')}: ${escapeHtml(params.errorCode)}</div>
      <div>${escapeHtml(zh ? '版本' : 'Version')}: ${escapeHtml(formatVersionWithCommit({ appVersion: params.appVersion, gitCommit: params.gitCommit }))} · ${escapeHtml(zh ? '连续失败' : 'Failures')}: ${params.consecutiveFailures}</div>
      <div>${escapeHtml(redactText(params.errorMessage).slice(0, 240))}</div>
    </div>
    ${noticeBlock}
    <div class="actions">
      <a class="btn primary" href="${ACTION_ORIGIN}/retry">${escapeHtml(zh ? '重试启动' : 'Retry launch')}</a>
      ${backupButton}
      <a class="btn" href="${ACTION_ORIGIN}/export-diagnostics">${escapeHtml(zh ? '导出启动诊断包 (.zip)' : 'Export startup diagnostics (.zip)')}</a>
      <a class="btn" href="${ACTION_ORIGIN}/open-data">${escapeHtml(zh ? '打开本地数据目录' : 'Open local data folder')}</a>
      <a class="btn" href="${ACTION_ORIGIN}/quit">${escapeHtml(zh ? '退出' : 'Quit')}</a>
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
    const settle = (choice: RecoveryChoice) => {
      if (settled) return;
      settled = true;
      if (!win.isDestroyed()) win.close();
      resolve(choice);
    };

    const render = (notice?: string) => {
      const backups = listMigrationBackups(options.root);
      const html = buildRecoveryHtml({
        language: options.language,
        dark: nativeTheme.shouldUseDarkColors,
        appVersion: options.appVersion,
        gitCommit: options.gitCommit,
        errorCode: options.errorCode,
        errorMessage: options.errorMessage,
        consecutiveFailures: options.consecutiveFailures,
        latestBackup: backups[0],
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
      const zh = options.language === 'zh-CN';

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
      if (action === 'export-diagnostics') {
        void (async () => {
          const bytes = buildStartupDiagnosticsZip(options);
          const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const saved = await dialog.showSaveDialog(win, {
            defaultPath: `TideHand-startup-diag-${stamp}.zip`,
            filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
          });
          if (!saved.canceled && saved.filePath) {
            await writeFile(saved.filePath, bytes, { mode: 0o600 });
            shell.showItemInFolder(saved.filePath);
            render(zh ? '已导出启动诊断包。' : 'Startup diagnostics exported.');
          }
        })().catch(() => {
          render(zh ? '导出失败，请直接打开本地数据目录。' : 'Export failed. Open the local data folder instead.');
        });
        return;
      }
      if (action === 'restore') {
        const backups = listMigrationBackups(options.root);
        const latest = backups[0];
        if (!latest) {
          render(zh ? '未找到可用的迁移备份。' : 'No migration backup available.');
          return;
        }
        try {
          restoreFromBackup(options.root, latest.id);
          render(
            zh
              ? `已从备份（schema v${latest.version}）还原，原文件已保留在 backups/pre-restore-*，请点击「重试启动」。`
              : `Restored from backup (schema v${latest.version}). Previous files were preserved under backups/pre-restore-*. Click Retry launch.`,
          );
        } catch {
          render(zh ? '备份还原失败，原数据未受破坏。' : 'Backup restore failed; existing data was left intact.');
        }
      }
    });

    render();
  });
}
