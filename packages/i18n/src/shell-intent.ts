import type { SupportedLocale } from './locale';

interface ShellIntentCopy {
  zh: string;
  en: string;
}

const VALID_BIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/u;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const SUDO_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '-R']);
const ENV_VALUE_FLAGS = new Set(['-u', '-C', '-S']);

/**
 * Tokenizes the leading shell words while respecting basic single/double quotes
 * without executing anything. Only inspects the first few words needed for intent
 * classification.
 */
function tokenizeLeadingShellWords(command: string, maxWords = 10): string[] {
  const words: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      if (current) {
        words.push(current);
        current = '';
      }
      break;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        words.push(current);
        current = '';
        if (words.length >= maxWords) break;
      }
      continue;
    }
    current += ch;
  }
  if (current && words.length < maxWords) {
    words.push(current);
  }
  return words;
}

/**
 * Splits a shell command string on unquoted `;`, `&&`, `||`, and newlines so
 * separators inside quoted values (e.g. `export API_SECRET="a;b" && curl ...`)
 * never split a secret literal into a fake command name.
 */
function splitUnquotedCommandSegments(raw: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      current += ch;
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush();
      continue;
    }
    if ((ch === '&' && raw[i + 1] === '&') || (ch === '|' && raw[i + 1] === '|')) {
      flush();
      i += 1;
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

/**
 * Splits a chained shell command (`cd foo && date ...`) and picks the first
 * substantive segment after skipping trivial `cd` / `export` / `set` preambles.
 */
function pickPrimaryCommandSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const segments = splitUnquotedCommandSegments(trimmed);
  for (const seg of segments) {
    const first = tokenizeLeadingShellWords(seg, 2)[0]?.toLowerCase() ?? '';
    if (first === 'cd' || first === 'export' || first === 'set' || first === 'unset' || first === 'umask') {
      continue;
    }
    return seg;
  }
  return segments[0] ?? trimmed;
}

function normalizeBinName(token: string): string {
  return token.replace(/^.*\//u, '').toLowerCase();
}

function extractCommandAndSubcommand(rawCommand: string): { bin: string; sub: string; rest: string[] } | null {
  const segment = pickPrimaryCommandSegment(rawCommand);
  const tokens = tokenizeLeadingShellWords(segment, 14);
  let idx = 0;

  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (ENV_ASSIGN_RE.test(token)) {
      idx += 1;
      continue;
    }
    const lower = normalizeBinName(token);
    if (lower === 'env' || lower === 'sudo' || lower === 'time' || lower === 'nohup' || lower === 'command') {
      idx += 1;
      const valueFlags = lower === 'sudo' ? SUDO_VALUE_FLAGS : lower === 'env' ? ENV_VALUE_FLAGS : null;
      while (idx < tokens.length) {
        const flag = tokens[idx]!;
        if (flag === '--') {
          idx += 1;
          break;
        }
        if (lower === 'env' && ENV_ASSIGN_RE.test(flag)) {
          idx += 1;
          continue;
        }
        if (flag.startsWith('-')) {
          idx += 1;
          if (valueFlags?.has(flag) && idx < tokens.length) {
            idx += 1;
          }
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  const rawBin = tokens[idx];
  if (!rawBin) return null;
  const bin = normalizeBinName(rawBin);
  const rest = tokens.slice(idx + 1);
  // Skip leading flags like `git -C path status` or `pnpm --filter app test` to locate the subcommand.
  let sub = '';
  for (let i = 0; i < rest.length; i += 1) {
    const part = rest[i]!;
    if (part.startsWith('-')) {
      if (
        (part === '-C' || part === '--filter' || part === '-f' || part === '-p' || part === '-m') &&
        i + 1 < rest.length
      ) {
        i += 1;
      }
      continue;
    }
    sub = part.toLowerCase();
    break;
  }
  return { bin, sub, rest };
}

const KNOWN_SHELL_INTENTS: readonly ShellIntentCopy[] = [
  { zh: '查看当前系统时间', en: 'Check date & time' },
  { zh: '查看当前工作目录', en: 'Check working directory' },
  { zh: '查看系统环境信息', en: 'Check system environment' },
  { zh: '查看 Git 仓库状态', en: 'Check Git status' },
  { zh: '查看代码变更', en: 'Inspect Git diff' },
  { zh: '查看提交历史', en: 'Inspect Git history' },
  { zh: '查看分支与仓库信息', en: 'Inspect Git branches' },
  { zh: '提交代码变更', en: 'Commit Git changes' },
  { zh: '推送代码更新', en: 'Push Git changes' },
  { zh: '拉取远端更新', en: 'Fetch remote updates' },
  { zh: '调整 Git 分支状态', en: 'Update Git branch' },
  { zh: '克隆代码仓库', en: 'Clone repository' },
  { zh: '执行 Git 操作', en: 'Run Git command' },
  { zh: '查看或处理 GitHub PR', en: 'Inspect GitHub PR' },
  { zh: '查看 GitHub Issue', en: 'Inspect GitHub issue' },
  { zh: '查看 CI 运行状态', en: 'Inspect CI workflow' },
  { zh: '调用 GitHub CLI', en: 'Run GitHub CLI' },
  { zh: '查看目录与文件', en: 'List workspace files' },
  { zh: '检索文件内容', en: 'Search file contents' },
  { zh: '读取并处理文件内容', en: 'Read file contents' },
  { zh: '运行测试与校验', en: 'Run tests & checks' },
  { zh: '构建与类型检查', en: 'Build & typecheck' },
  { zh: '检查代码规范', en: 'Run lint & format' },
  { zh: '安装或更新依赖', en: 'Install dependencies' },
  { zh: '启动本地开发服务', en: 'Start local service' },
  { zh: '运行项目任务', en: 'Run project script' },
  { zh: '运行自动化测试', en: 'Run test suite' },
  { zh: '运行项目测试', en: 'Run project tests' },
  { zh: '构建项目', en: 'Build project' },
  { zh: '构建与编译项目', en: 'Build & compile project' },
  { zh: '管理软件包与依赖', en: 'Manage packages' },
  { zh: '请求网络数据', en: 'Fetch network data' },
  { zh: '运行脚本', en: 'Run script' },
  { zh: '整理工作区文件', en: 'Manage workspace files' },
  { zh: '检查本地进程与端口', en: 'Check local processes' },
  { zh: '查询数据库', en: 'Query database' },
  { zh: '操作容器与部署服务', en: 'Manage containers & deploy' },
  { zh: '执行远程 SSH 操作', en: 'Run remote SSH command' },
  { zh: '执行终端命令', en: 'Run shell command' },
  { zh: '执行远程 SSH 命令', en: 'Run SSH command' },
];

const EN_SHELL_INTENT_TO_ZH = new Map<string, string>(
  KNOWN_SHELL_INTENTS.map((item) => [item.en.toLowerCase(), item.zh]),
);

function classifyShellIntent(bin: string, sub: string, rest: string[]): ShellIntentCopy | null {
  if (bin === 'date' || bin === 'cal') {
    return { zh: '查看当前系统时间', en: 'Check date & time' };
  }
  if (bin === 'pwd') {
    return { zh: '查看当前工作目录', en: 'Check working directory' };
  }
  if (
    bin === 'whoami' ||
    bin === 'id' ||
    bin === 'uname' ||
    bin === 'sw_vers' ||
    bin === 'hostname' ||
    bin === 'uptime' ||
    bin === 'which'
  ) {
    return { zh: '查看系统环境信息', en: 'Check system environment' };
  }
  if (bin === 'git') {
    switch (sub) {
      case 'status':
        return { zh: '查看 Git 仓库状态', en: 'Check Git status' };
      case 'diff':
        return { zh: '查看代码变更', en: 'Inspect Git diff' };
      case 'log':
      case 'show':
      case 'blame':
        return { zh: '查看提交历史', en: 'Inspect Git history' };
      case 'branch':
      case 'worktree':
      case 'remote':
      case 'tag':
        return { zh: '查看分支与仓库信息', en: 'Inspect Git branches' };
      case 'add':
      case 'commit':
        return { zh: '提交代码变更', en: 'Commit Git changes' };
      case 'push':
        return { zh: '推送代码更新', en: 'Push Git changes' };
      case 'pull':
      case 'fetch':
        return { zh: '拉取远端更新', en: 'Fetch remote updates' };
      case 'checkout':
      case 'switch':
      case 'merge':
      case 'rebase':
      case 'cherry-pick':
      case 'stash':
        return { zh: '调整 Git 分支状态', en: 'Update Git branch' };
      case 'clone':
        return { zh: '克隆代码仓库', en: 'Clone repository' };
      default:
        return { zh: '执行 Git 操作', en: 'Run Git command' };
    }
  }
  if (bin === 'gh') {
    if (sub === 'pr') return { zh: '查看或处理 GitHub PR', en: 'Inspect GitHub PR' };
    if (sub === 'issue') return { zh: '查看 GitHub Issue', en: 'Inspect GitHub issue' };
    if (sub === 'run') return { zh: '查看 CI 运行状态', en: 'Inspect CI workflow' };
    return { zh: '调用 GitHub CLI', en: 'Run GitHub CLI' };
  }
  if (
    bin === 'ls' ||
    bin === 'find' ||
    bin === 'fd' ||
    bin === 'tree' ||
    bin === 'du' ||
    bin === 'df' ||
    bin === 'stat' ||
    bin === 'wc'
  ) {
    return { zh: '查看目录与文件', en: 'List workspace files' };
  }
  if (bin === 'rg' || bin === 'grep' || bin === 'egrep' || bin === 'fgrep' || bin === 'ag' || bin === 'ack') {
    return { zh: '检索文件内容', en: 'Search file contents' };
  }
  if (
    bin === 'cat' ||
    bin === 'head' ||
    bin === 'tail' ||
    bin === 'less' ||
    bin === 'more' ||
    bin === 'bat' ||
    bin === 'sed' ||
    bin === 'awk' ||
    bin === 'jq' ||
    bin === 'yq'
  ) {
    return { zh: '读取并处理文件内容', en: 'Read file contents' };
  }
  if (bin === 'pnpm' || bin === 'npm' || bin === 'yarn' || bin === 'bun' || bin === 'npx') {
    const joined = rest.join(' ').toLowerCase();
    if (
      sub === 'test' ||
      joined.includes('test') ||
      joined.includes('vitest') ||
      joined.includes('jest') ||
      sub.startsWith('check')
    ) {
      return { zh: '运行测试与校验', en: 'Run tests & checks' };
    }
    if (
      sub === 'build' ||
      sub === 'typecheck' ||
      joined.includes('build') ||
      joined.includes('typecheck') ||
      joined.includes('tsc')
    ) {
      return { zh: '构建与类型检查', en: 'Build & typecheck' };
    }
    if (
      sub === 'lint' ||
      sub === 'format' ||
      sub === 'fmt' ||
      joined.includes('eslint') ||
      joined.includes('prettier')
    ) {
      return { zh: '检查代码规范', en: 'Run lint & format' };
    }
    if (sub === 'install' || sub === 'i' || sub === 'add' || sub === 'ci' || sub === 'update' || sub === 'up') {
      return { zh: '安装或更新依赖', en: 'Install dependencies' };
    }
    if (sub === 'dev' || sub === 'start' || sub === 'serve') {
      return { zh: '启动本地开发服务', en: 'Start local service' };
    }
    return { zh: '运行项目任务', en: 'Run project script' };
  }
  if (bin === 'pytest' || bin === 'vitest' || bin === 'jest' || bin === 'mocha') {
    return { zh: '运行自动化测试', en: 'Run test suite' };
  }
  if (
    bin === 'cargo' ||
    bin === 'go' ||
    bin === 'swift' ||
    bin === 'xcodebuild' ||
    bin === 'gradle' ||
    bin === 'gradlew' ||
    bin === 'mvn'
  ) {
    if (sub === 'test') return { zh: '运行项目测试', en: 'Run project tests' };
    return { zh: '构建项目', en: 'Build project' };
  }
  if (bin === 'tsc' || bin === 'swiftc' || bin === 'make' || bin === 'cmake' || bin === 'eas') {
    return { zh: '构建与编译项目', en: 'Build & compile project' };
  }
  if (
    bin === 'pip' ||
    bin === 'pip3' ||
    bin === 'uv' ||
    bin === 'brew' ||
    bin === 'apt' ||
    bin === 'apt-get' ||
    bin === 'pod'
  ) {
    return { zh: '管理软件包与依赖', en: 'Manage packages' };
  }
  if (bin === 'curl' || bin === 'wget' || bin === 'http' || bin === 'ping' || bin === 'dig' || bin === 'nslookup') {
    return { zh: '请求网络数据', en: 'Fetch network data' };
  }
  if (
    bin === 'python' ||
    bin === 'python3' ||
    bin === 'node' ||
    bin === 'tsx' ||
    bin === 'ts-node' ||
    bin === 'ruby' ||
    bin === 'perl' ||
    bin === 'php' ||
    bin === 'bash' ||
    bin === 'sh' ||
    bin === 'zsh'
  ) {
    return { zh: '运行脚本', en: 'Run script' };
  }
  if (
    bin === 'mkdir' ||
    bin === 'touch' ||
    bin === 'cp' ||
    bin === 'mv' ||
    bin === 'rm' ||
    bin === 'ln' ||
    bin === 'chmod' ||
    bin === 'tar' ||
    bin === 'zip' ||
    bin === 'unzip' ||
    bin === 'gzip' ||
    bin === 'rsync'
  ) {
    return { zh: '整理工作区文件', en: 'Manage workspace files' };
  }
  if (
    bin === 'ps' ||
    bin === 'lsof' ||
    bin === 'top' ||
    bin === 'kill' ||
    bin === 'pkill' ||
    bin === 'pgrep' ||
    bin === 'launchctl'
  ) {
    return { zh: '检查本地进程与端口', en: 'Check local processes' };
  }
  if (bin === 'sqlite3' || bin === 'psql' || bin === 'mysql' || bin === 'redis-cli' || bin === 'mongosh') {
    return { zh: '查询数据库', en: 'Query database' };
  }
  if (bin === 'docker' || bin === 'docker-compose' || bin === 'kubectl' || bin === 'helm' || bin === 'wrangler') {
    return { zh: '操作容器与部署服务', en: 'Manage containers & deploy' };
  }
  if (bin === 'ssh' || bin === 'scp' || bin === 'sftp') {
    return { zh: '执行远程 SSH 操作', en: 'Run remote SSH command' };
  }
  return null;
}

/**
 * Localizes a previously formatted English shell intent label (produced by host
 * `step-labels.ts`, such as `"Check date & time"`, `"Run script"`, or `"Run foo"`)
 * without mistaking English prose words (`Run`, `Check`) for executable names.
 */
export function localizeShellIntentLabel(
  label: string | undefined | null,
  locale: SupportedLocale = 'en',
): string | undefined {
  const trimmed = typeof label === 'string' ? label.trim() : '';
  if (!trimmed) return undefined;
  const zh = locale === 'zh-CN';
  const exactZh = EN_SHELL_INTENT_TO_ZH.get(trimmed.toLowerCase());
  if (exactZh) {
    return zh ? exactZh : trimmed;
  }
  const runBinMatch = trimmed.match(/^Run\s+([A-Za-z0-9][A-Za-z0-9._-]{0,23})$/u);
  if (runBinMatch?.[1]) {
    return zh ? `执行命令 · ${runBinMatch[1]}` : trimmed;
  }
  return undefined;
}

/**
 * Translates a raw shell command string into a concise, human-readable intent
 * phrase suitable for step rails, Lock Screen Live Activities, and Dynamic Island
 * without exposing flags, quotes, pipelines, or secrets.
 */
export function summarizeShellCommandIntent(
  command: string | undefined | null,
  locale: SupportedLocale = 'en',
): string | undefined {
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) return undefined;
  const parsed = extractCommandAndSubcommand(trimmed);
  if (!parsed) return undefined;

  const zh = locale === 'zh-CN';
  const matched = classifyShellIntent(parsed.bin, parsed.sub, parsed.rest);
  if (matched) {
    return zh ? matched.zh : matched.en;
  }
  if (VALID_BIN_RE.test(parsed.bin)) {
    return zh ? `执行命令 · ${parsed.bin}` : `Run ${parsed.bin}`;
  }
  return zh ? '执行终端命令' : 'Run shell command';
}
