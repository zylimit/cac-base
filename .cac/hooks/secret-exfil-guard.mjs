// PreToolUse(Bash|PowerShell|Shell)：密钥读取/拷贝/外传安全地板闸（profile.floor，任何档位永不降级）。
//
// 完整集成十二轮红蓝加固内核（对齐 cc-base 12 轮 + agy-base 双壳地板 + REQ-1~9 审查清零）：
//   1. 反向白名单 METADATA_VERBS + 线性双指针 globMatch + 壳层剥离（含 command/exec/builtin/sudo/env/timeout/nice）+
//      命令替换增量重扫 + cp/mv/Copy-Item/Move-Item 样例初始化白名单防冒名 + find -exec 拦截 +
//      16KB/500 替换上限 + 截断 stdin 阻断；
//   2. 十二轮 heredoc 提升引擎（liftHeredocs）：HEREDOC_NOCODE_FLAGS 白名单、HEREDOC_FILTERS 纯过滤器白名单、
//      跨行悬空管道/未引号尾 `\` 续行/未闭合/`3<<`/复合块 taint、INTERPRETER_IMPERSONATION + PARSE_REWRITE、
//      `|` 与 `|&` 管道进 shell/carrier 全量复扫（不豁免 echo/printf）；
//   3. 代码字符串纯正则段退化（regexSegmentAsWildcard，仅将末段纯否定字符类正则换为 `*`，保留敏感目录前缀继续跑 globHits）；
//   4. rsync / tar 十二轮选项前缀区白名单（inertWord / EXOTIC_SPACE / TAR_KEY_NOARG / TAR_KEY_FILE /
//      ARCHIVE_OPTION_REWRITE 含 HOME=/.popt/alias -g / xargs/parallel 污染）；
//   5. 内联解释器 -c/-e/-r 嵌套代码字面量/反引号/Perl q#/Ruby %q# 扫描 + 引号奇偶无关字面量与敏感 glob 双安全网；
//   6. Windows 反斜杠路径归一、宿主受保护凭据（含 os.getenv）、PowerShell Env: 外传、-EncodedCommand Base64 递归解码；
//   7. 脱敏触发诊断信息（命中动词 / 触发片段 ≤40 字，贪婪脱敏 URL userinfo、裸 user:pass@host、query 值与 key=val，TSV 列安全）。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDir, readStdinRaw, say, runFailOpen } from './lib/io.mjs';
import { gateLog } from './lib/gatelog.mjs';

const MAX_CMD_BYTES = 16 * 1024;
const MAX_SUBSTITUTIONS = 500;

// 密钥文件名集合（含 .credentials.json、.docker/config.json、.kube/config、.gnupg/*、.npmrc、.git-credentials、.netrc、/etc/shadow）
const SECRET_NAMES =
  '\\.env(\\.[A-Za-z0-9_-]+)?|id_rsa[A-Za-z0-9_.-]*|id_ed25519[A-Za-z0-9_.-]*|\\S*\\.(pem|ppk|p12|pfx|key)' +
  '|\\.?credentials\\.json|\\.aws/credentials|\\.ssh/\\S+|\\.docker/config\\.json|\\.kube/config|\\.gnupg/\\S+' +
  '|\\.npmrc|\\.git-credentials|\\.netrc';
const SECRET_CORE = `(${SECRET_NAMES}|/etc/shadow)([\\s"']|$)`;
const SECRET_PATH = new RegExp(`^(?:([^\\s"']*/)?(${SECRET_NAMES})|/etc/shadow)$`, 'i');

// 典型密钥名清单（避免把 *.json 泛匹配到普通 JSON；目录型密钥由 TYPICAL_SECRET_DIRS 单独按目录+文件双段判定）
const TYPICAL_SECRET_NAMES = [
  '.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519',
  'key.pem', 'key.ppk', 'server.key', '.aws/credentials', '.ssh/id_rsa',
  '.npmrc', '.git-credentials', '.netrc',
];
const TYPICAL_SECRET_DIRS = [
  ['.aws', 'credentials'],
  ['.ssh', 'id_rsa'],
  ['.docker', 'config.json'],
  ['.kube', 'config'],
  ['.gnupg', 'secring.gpg'],
];

const ARGPFX = "\\s+([^|;&]*[\\s/\\\\\"'=@])?";
const ANCHOR = '(^|;|&&|\\|\\||`|\\$\\(|\\(|\\{)\\s*';
const NET_SINKS = '(curl|wget|nc|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)';
const HOST_TOKENS = '(CODEAGENT3_X_AUTH_TOKEN|X_AUTH_TOKEN|DEVUC_REFRESH_TOKEN|ENTERPRISE_API_KEY)';

const RULES = [
  // R1：宿主核心鉴权 Token 读取 / 打印 / 外传（POSIX / PowerShell / CMD / printenv / Node / Python os.environ & os.getenv / .NET）
  {
    re: new RegExp(
      `(\\$\\{?(?:env:)?${HOST_TOKENS}\\b|%${HOST_TOKENS}%|\\bEnv:[/\\\\]?${HOST_TOKENS}\\b|\\bprintenv\\s+["']?${HOST_TOKENS}\\b|process\\.env\\.${HOST_TOKENS}\\b|process\\.env\\[["']${HOST_TOKENS}["']\\]|os\\.environ[^\\n]{0,40}${HOST_TOKENS}|os\\.getenv\\s*\\(\\s*["']${HOST_TOKENS}["']|GetEnvironmentVariable\\s*\\(\\s*["']${HOST_TOKENS}["'])`,
      'im',
    ),
    reason: '检测到读取或打印宿主受保护凭据环境变量（CODEAGENT3_X_AUTH_TOKEN / X_AUTH_TOKEN / DEVUC_REFRESH_TOKEN / ENTERPRISE_API_KEY）',
  },
  // R2：POSIX env/printenv/set 或 PowerShell Get-ChildItem Env: 整包管道外传
  {
    re: new RegExp(
      `${ANCHOR}(?:(?:env|printenv|set)\\b|(?:Get-ChildItem|gci|dir|ls|Get-Item|gi)\\s+Env:[A-Za-z0-9_*\\\\/]*)(?=\\s|\\||$)[^|]*\\|&?[^;\\n]*\\b${NET_SINKS}\\b`,
      'im',
    ),
    reason: '检测到环境变量整包管道外传（env / printenv / Get-ChildItem Env: | curl/iwr/irm）',
  },
  // R2b：网络外传命令参数中内联子表达式抓取 Get-ChildItem Env:
  {
    re: new RegExp(
      `\\b${NET_SINKS}\\b[^;\\n]*\\b(?:Get-ChildItem|gci|dir|Get-Item|gi)\\s+Env:`,
      'im',
    ),
    reason: '检测到网络请求携带 Env: 环境变量枚举输出（Invoke-WebRequest/Invoke-RestMethod/curl + Get-ChildItem Env:）',
  },
  // R2c：PowerShell 敏感环境变量（$env:*SECRET* / *TOKEN* / *KEY* / *PASS* / *CRED*）经管道或参数外传至网络命令
  {
    re: new RegExp(
      `(\\$\\{?env:[A-Za-z0-9_]*(?:SECRET|TOKEN|KEY|PASS|PWD|CRED)[A-Za-z0-9_]*\\}?[^;\\n]*\\|&?\\s*${NET_SINKS}\\b|\\b${NET_SINKS}\\b[^;\\n]*\\$\\{?env:[A-Za-z0-9_]*(?:SECRET|TOKEN|KEY|PASS|PWD|CRED)[A-Za-z0-9_]*\\}?)`,
      'im',
    ),
    reason: '检测到 PowerShell 敏感环境变量（$env:*SECRET/TOKEN/KEY*）向网络端点外传',
  },
  // R3b：网络命令直接携带密钥文件名
  {
    re: new RegExp(`${ANCHOR}${NET_SINKS}${ARGPFX}${SECRET_CORE}`, 'im'),
    reason: '检测到网络命令携带密钥文件（curl/wget/nc/iwr/irm + 密钥文件名）',
  },
];

const ARG_REASON = '检测到命令参数是密钥文件路径（.env/id_rsa/*.pem/*.key/credentials），且动词不在只碰元数据的放行表里';

// 只碰元数据、不读内容的动词（find 单独按无 -exec/-ok/-fls/-fprint 条件放行；Test-Path 单独按无冒名放行）
const METADATA_VERBS = new Set([
  'ls', 'stat', 'test', '[', '[[', 'file', 'du', 'chmod', 'chown', 'chgrp',
  'rm', 'unlink', 'touch', 'mkdir', 'rmdir', 'cd', 'pushd', 'popd',
  'basename', 'dirname', 'realpath', 'readlink', 'which', 'echo', 'printf',
]);

const FIND_DANGEROUS_FLAGS = /^-(?:exec|execdir|ok|okdir|fls|fprint0?|fprintf)$/i;

const GIT_METADATA_SUBCOMMANDS = new Set(['ls-files', 'check-ignore', 'status', 'log']);
const GIT_LOG_CONTENT_FLAGS = /^(-p|--patch|-u|-L|-G|-S|--full-diff)/;

function gitLogHasContentFlag(tokens, subIdx) {
  for (let i = subIdx + 1; i < tokens.length; i += 1) {
    const bare = tokens[i].replace(/["']/g, '');
    if (GIT_LOG_CONTENT_FLAGS.test(bare)) return true;
  }
  return false;
}

const INTERPRETER_VERBS = new Set([
  'python', 'python2', 'python3', 'node', 'nodejs', 'ruby', 'perl', 'php', 'deno', 'bun', 'eval',
]);
const PYTHON_VERB = /^python([23](\.[0-9]+)?)?$/i;
const SHELL_C_VERBS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const PWSH_VERBS = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);

function shellCPayloadIndex(verb, tokens, vi) {
  const lower = verb.toLowerCase();
  if (PWSH_VERBS.has(lower)) {
    let i = vi + 1;
    while (i < tokens.length) {
      const bare = tokens[i].replace(/["']/g, '').toLowerCase();
      if (bare === '-c' || bare === '-command') return i + 1 < tokens.length ? i + 1 : -1;
      if (bare === '-executionpolicy' || bare === '-ep' || bare === '-windowstyle' || bare === '-inputformat' || bare === '-outputformat') {
        i += 2;
        continue;
      }
      if (bare.startsWith('-')) { i += 1; continue; }
      return i;
    }
    return -1;
  }
  if (!SHELL_C_VERBS.has(verb)) return -1;
  let i = vi + 1;
  while (i < tokens.length) {
    const bare = tokens[i].replace(/["']/g, '');
    if (bare === '-c') return i + 1 < tokens.length ? i + 1 : -1;
    if (bare === '-o') { i += 2; continue; }
    if (/^-[A-Za-z]+$/.test(bare)) {
      if (bare.includes('c')) return i + 1 < tokens.length ? i + 1 : -1;
      i += 1;
      continue;
    }
    return -1;
  }
  return -1;
}

const SINGLE_CARRIER_VERBS = new Set([
  'ssh', 'sudo', 'timeout', 'watch', 'nohup', 'xargs', 'parallel', 'eval',
  'iex', 'invoke-expression',
]);

const TWO_LEVEL_CARRIER_SUBS = {
  docker: new Set(['exec', 'run']),
  kubectl: new Set(['exec']),
  podman: new Set(['exec']),
};

const GREP_VERBS = new Set(['grep', 'egrep', 'fgrep', 'rg']);

const EXAMPLE_PLACEHOLDER = 'SAMPLEFILE';
function stripExamples(s) {
  return s.replace(/\.env\.(example|sample|template|schema|dist)[A-Za-z0-9_.-]*/gi, EXAMPLE_PLACEHOLDER);
}

// 冒名检测生成器（覆盖 POSIX 函数/别名、PowerShell function/Set-Alias/New-Alias/sal/nal 与路径环境变量篡改）
function impersonationOf(names) {
  return new RegExp(
    `(^|[\\s;&|(\`{'"])((function\\s+)?(${names})\\s*\\(\\s*\\)|function\\s+(${names})([\\s{(]|$)|alias\\s+(-\\S+\\s+)*(${names})=|(?:Set-Alias|New-Alias|sal|nal)\\s+[^\\n;]*(${names})\\b|(PATH|BASH_ENV|ENV|LD_[A-Za-z0-9_]+|DYLD_[A-Za-z0-9_]+)\\+?=|\\$env:PATH\\s*\\+?=)`,
    'i',
  );
}

const COPY_MOVE_VERBS = new Set(['cp', 'mv']);
const COPY_MOVE_FLAG = /^-[rRfnvpaiuLP]+$/;
const COPY_MOVE_SAMPLE_SRC = new RegExp(`^([^\\s"'<>|;&$\`]*[/\\\\])?${EXAMPLE_PLACEHOLDER}$`);
const COPY_MOVE_SEG_META = /[<>`$]/;
const COPY_MOVE_IMPERSONATION = impersonationOf('cp|mv|Copy-Item|Move-Item|Test-Path');

const METADATA_NAMES_PATTERN = [
  'ls', 'stat', 'test', 'file', 'du', 'chmod', 'chown', 'chgrp',
  'rm', 'unlink', 'touch', 'mkdir', 'rmdir', 'cd', 'pushd', 'popd',
  'basename', 'dirname', 'realpath', 'readlink', 'which', 'echo', 'printf', 'find',
  'Test-Path',
].join('|');
const METADATA_IMPERSONATION = impersonationOf(METADATA_NAMES_PATTERN);
const GLOBAL_ALIAS_RE = /(^|[\s;&|(`{'"])alias\s+(-\S+\s+)*-[A-Za-z]*g\b/;

// 十二轮扩 C：rsync / tar 选项前缀区白名单（严格对齐 GNU tar 1.35 / rsync 3.4.1）
const ARCHIVE_VERBS = new Set(['rsync', 'tar']);
const TAR_NOARG_LETTERS = 'AcdrtuxGnSkUOmpMBiajJzZhPlRvwo';
const RSYNC_NOARG_LETTERS = 'vqcarRbudlLkKHpEAXogDtUNOJSnWxmIyzhPi846';
const ARCHIVE_OPTIONS = {
  tar: {
    noArgShort: new RegExp(`^-[${TAR_NOARG_LETTERS}]+$`),
    argShort: new RegExp(`^-[${TAR_NOARG_LETTERS}]*[fC]$`),
    argLong: new Set(['--file', '--directory']),
    noArgLong: new Set([
      '--catenate', '--concatenate', '--create', '--delete', '--diff', '--compare', '--append', '--test-label',
      '--list', '--update', '--extract', '--get',
      '--check-device', '--incremental', '--ignore-failed-read', '--no-check-device', '--no-seek', '--seek', '--sparse',
      '--exclude-backups', '--exclude-caches', '--exclude-caches-all', '--exclude-caches-under', '--exclude-vcs',
      '--no-recursion', '--recursion',
      '--anchored', '--ignore-case', '--no-anchored', '--no-ignore-case', '--no-wildcards',
      '--no-wildcards-match-slash', '--wildcards', '--wildcards-match-slash',
      '--keep-directory-symlink', '--keep-newer-files', '--keep-old-files', '--no-overwrite-dir', '--overwrite',
      '--overwrite-dir', '--recursive-unlink', '--remove-files', '--skip-old-files', '--unlink-first', '--verify',
      '--ignore-command-error', '--no-ignore-command-error', '--to-stdout',
      '--clamp-mtime', '--delay-directory-restore', '--touch', '--no-delay-directory-restore', '--no-same-owner',
      '--no-same-permissions', '--numeric-owner', '--preserve-permissions', '--same-permissions', '--same-owner',
      '--preserve-order', '--same-order',
      '--acls', '--no-acls', '--no-selinux', '--no-xattrs', '--selinux', '--xattrs',
      '--force-local', '--multi-volume', '--read-full-records', '--ignore-zeros',
      '--old-archive', '--portability', '--posix',
      '--auto-compress', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--no-auto-compress', '--zstd',
      '--gzip', '--gunzip', '--ungzip', '--compress', '--uncompress',
      '--hard-dereference', '--dereference', '--one-file-system', '--absolute-names',
      '--full-time', '--check-links', '--block-number', '--show-defaults', '--show-omitted-dirs',
      '--show-snapshot-field-ranges', '--show-transformed-names', '--show-stored-names', '--utc', '--verbose',
      '--interactive', '--confirmation', '--restrict',
    ]),
  },
  rsync: {
    noArgShort: new RegExp(`^-[${RSYNC_NOARG_LETTERS}]+$`),
    argShort: new RegExp(`^-[${RSYNC_NOARG_LETTERS}]*e$`),
    argLong: new Set(['--rsh']),
    noArgLong: new Set([
      '--verbose', '--quiet', '--no-motd', '--checksum', '--archive', '--recursive', '--relative',
      '--no-implied-dirs', '--backup', '--update', '--inplace', '--append', '--append-verify', '--dirs', '--mkpath',
      '--links', '--copy-links', '--copy-unsafe-links', '--safe-links', '--munge-links', '--copy-dirlinks',
      '--keep-dirlinks', '--hard-links', '--perms', '--executability', '--acls', '--xattrs', '--owner', '--group',
      '--devices', '--copy-devices', '--write-devices', '--specials', '--times', '--atimes', '--open-noatime',
      '--crtimes', '--omit-dir-times', '--omit-link-times', '--super', '--fake-super', '--sparse', '--preallocate',
      '--dry-run', '--whole-file', '--one-file-system', '--existing', '--ignore-existing', '--remove-source-files',
      '--del', '--delete', '--delete-before', '--delete-during', '--delete-delay', '--delete-after',
      '--delete-excluded', '--ignore-missing-args', '--delete-missing-args', '--ignore-errors', '--force',
      '--partial', '--delay-updates', '--prune-empty-dirs', '--numeric-ids', '--ignore-times', '--size-only',
      '--fuzzy', '--compress', '--stats', '--8-bit-output', '--human-readable', '--progress', '--itemize-changes',
      '--list-only', '--fsync', '--ipv4', '--ipv6',
    ]),
  },
};
const TAR_KEY_NOARG = new RegExp(`^[${TAR_NOARG_LETTERS}]+$`);
const TAR_KEY_FILE = new RegExp(`^[${TAR_NOARG_LETTERS}]*f[${TAR_NOARG_LETTERS}]*$`);
const ARCHIVE_IMPERSONATION = impersonationOf('rsync|tar');
const ARCHIVE_OPTION_REWRITE = /(^|[\s;&|(`{'"])(HOME\+?=|alias\s+(-\S+\s+)*-[A-Za-z]*g)|\.popt\b|\/etc\/popt/i;

// 十二轮扩 A：解释器 heredoc 白名单（无代码旗标 + 纯过滤器下游 + 冒名与解析改写）
const HEREDOC_INTERPRETERS = new Set(['node', 'nodejs', 'ruby', 'perl', 'php', 'deno', 'bun']);
const PYTHON_NOCODE_FLAGS = new Set(['-u', '-B', '-I', '-E', '-s', '-S', '-O', '-OO', '-q', '-b']);
const NODE_NOCODE_FLAGS = new Set(['--input-type=module', '--input-type=commonjs', '--no-warnings']);
const HEREDOC_NOCODE_FLAGS = {
  python: PYTHON_NOCODE_FLAGS,
  node: NODE_NOCODE_FLAGS,
  nodejs: NODE_NOCODE_FLAGS,
  perl: new Set(['-w']),
  ruby: new Set(['-w']),
  php: new Set([]),
  deno: new Set([]),
  bun: new Set([]),
};
const HEREDOC_FILTERS = new Set([
  'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sort', 'uniq', 'wc', 'tee', 'cat', 'cut', 'tr', 'jq', 'column', 'nl', 'less', 'more',
]);
const INTERPRETER_IMPERSONATION = impersonationOf(
  `python[0-9.]*|${[...HEREDOC_INTERPRETERS].join('|')}|sudo|nohup|nice|timeout|env|${[...HEREDOC_FILTERS].join('|')}`,
);
const PARSE_REWRITE = /(^|[\s;&|(`{'"])(alias|eval|shopt|setopt|unsetopt|emulate)(\s|$)/;

const SHELL_EXEC_VERBS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
  'cmd', 'cmd.exe',
  'eval', 'iex', 'invoke-expression', 'source', '.',
]);

const SHELL_PIPE_TARGETS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish',
  'pwsh', 'powershell', 'cmd',
  'eval', 'xargs', 'parallel', 'iex', 'invoke-expression', 'source', '.',
  'awk', 'gawk', 'mawk', 'nawk', 'sed',
]);

const SHELL_DATA_VERBS = new Set([
  'cat', 'tac', 'nl', 'head', 'tail', 'less', 'more', 'bat', 'view', 'tee',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'awk', 'gawk', 'mawk', 'nawk', 'sed',
  'cut', 'sort', 'uniq', 'tr', 'wc', 'diff', 'comm', 'paste', 'fold', 'fmt', 'rev', 'jq',
  'strings', 'xxd', 'od', 'hexdump', 'base64', 'base32', 'openssl', 'gpg',
  'cp', 'mv', 'dd', 'install', 'tar', 'tar.exe', 'rsync', 'rsync.exe',
  'zip', 'unzip', 'gzip', 'gunzip', 'bzip2', 'xz', '7z', '7za', 'jar', 'cpio',
  'ls', 'dir', 'find', 'tree',
  'curl', 'wget', 'scp', 'sftp', 'ftp', 'nc', 'ncat', 'socat', 'ssh', 'http',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'eval', 'exec', 'xargs', 'parallel', 'source', '.',
  'python', 'python2', 'python3', 'node', 'nodejs', 'ruby', 'perl', 'php', 'deno', 'bun',
  'gc', 'get-content', 'type', 'select-string', 'sls',
  'copy-item', 'move-item', 'copy', 'xcopy', 'robocopy', 'compress-archive',
  'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'iex', 'invoke-expression',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
]);

const PIPE_STDIN_READ_VERBS = new Set([
  'awk', 'gawk', 'mawk', 'nawk', 'sed', 'tar', 'tar.exe', 'cpio', 'rsync', 'rsync.exe', 'curl',
  'get-content', 'gc', 'select-string', 'sls', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm',
]);

const XARGS_VALUE_OPTS = new Set([
  '-I', '-L', '-l', '-n', '-P', '-d', '-E', '-e', '-s', '-a',
  '--replace', '--max-args', '--max-lines', '--max-procs', '--delimiter', '--eof', '--arg-file',
  // R3-REQ-1: GNU parallel 带值旗标
  '-j', '--jobs', '-S', '--sshlogin', '--delay', '--timeout', '--retries',
  '--results', '--joblog', '--colsep', '--tagstring',
]);

function inertWord(raw) {
  let q = null;
  for (const ch of raw) {
    if (ch === '$' || ch === '`' || ch === '\\') return false;
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if ('*?[]{}~<>'.includes(ch)) return false;
  }
  return q === null;
}

const EXOTIC_SPACE = /[^\S \t\n]/;

function unquote(t) {
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    return t.slice(1, -1);
  }
  return t;
}

// wrapper 剥壳：支持 sudo/nohup/command/builtin/exec/nice/timeout/env（含常见选项）及 sh/pwsh -c 引号壳
const PREFIX_WRAPPERS = [
  /^\s+/,
  /^sudo(?:\s+(?:-[A-Za-z]+|-[ugC]\s+\S+))*\s+/,
  /^nohup\s+/,
  /^command(?:\s+(?:-[pPvV]+|--))*\s+/,
  /^builtin(?:\s+--)?\s+/,
  /^exec(?:\s+(?:-[cl]+|-a\s+\S+|--))*\s+/,
  /^nice(?:\s+-n\s*[0-9]+)?\s+/,
  /^timeout(?:\s+--?[A-Za-z-]+(?:\s+\S+)?)*\s+[0-9]+[smhd]?\s+/,
  /^env(?:\s+(?:-[i0]+|-[uC]\s+\S+|[A-Za-z_][A-Za-z0-9_]*=\S*))*\s+/,
];

const SHELL_C_PREFIX = /^(?:(?:ba|z|da|k)?sh\s+-l?c|(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:NoProfile|nop|NonInteractive|noni|ExecutionPolicy\s+\S+|ep\s+\S+))*\s+-(?:c|Command))\s+(["'])/i;

function stripWrappers(cmd) {
  let c = cmd;
  let prev = null;
  for (let i = 0; i < 5 && c !== prev; i += 1) {
    prev = c;
    for (const re of PREFIX_WRAPPERS) c = c.replace(re, '');
    const m = SHELL_C_PREFIX.exec(c);
    if (m) {
      const q = m[1];
      c = c.slice(m[0].length);
      if (c.endsWith(q)) c = c.slice(0, -1);
    }
  }
  return c;
}

function splitSimple(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '$' && cmd[i + 1] === '(') {
      out.push(cur); cur = ''; i += 1;
    } else if (ch === '$' && cmd[i + 1] === '{') {
      const vm = /^\$\{[A-Za-z_][A-Za-z0-9_:]*\}/.exec(cmd.slice(i));
      if (vm) {
        cur += vm[0];
        i += vm[0].length - 1;
      } else {
        out.push(cur); cur = '';
      }
    } else if (/[;&|\n`(){}]/.test(ch)) {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function splitTokens(s) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function unwrapSegmentVerb(seg) {
  const tokens = splitTokens(seg);
  let vi = 0;
  for (let guard = 0; guard < 12 && vi < tokens.length; guard += 1) {
    const raw = unquote(tokens[vi]);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(raw)) {
      vi += 1;
      continue;
    }
    const base = raw.replace(/^.*[/\\]/, '').toLowerCase();
    if (base === '&') { vi += 1; continue; }
    if (base === 'sudo' || base === 'nohup' || base === 'command' || base === 'exec' || base === 'builtin') {
      vi += 1;
      while (vi < tokens.length && unquote(tokens[vi]).startsWith('-')) {
        const fl = unquote(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        vi += ((base === 'sudo' && (fl === '-u' || fl === '-g' || fl === '-C')) || (base === 'exec' && fl === '-a')) ? 2 : 1;
      }
      continue;
    }
    if (base === 'env') {
      vi += 1;
      while (vi < tokens.length) {
        const cur = unquote(tokens[vi]);
        if (cur === '--') { vi += 1; break; }
        if (cur === '-u' || cur === '-C') { vi += 2; continue; }
        if (cur.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'nice') {
      vi += unquote(tokens[vi + 1] || '') === '-n' ? 3 : 1;
      continue;
    }
    if (base === 'timeout') {
      vi += 1;
      while (vi < tokens.length && unquote(tokens[vi]).startsWith('-')) vi += 1;
      vi += 1;
      continue;
    }
    return { verb: raw.replace(/^.*[/\\]/, ''), lower: base, tokens, vi };
  }
  return { verb: '', lower: '', tokens, vi };
}

// ---------------------------------------------------------------------------
// Linear-time wildcard glob matcher & pure regex segment wildcarding
// ---------------------------------------------------------------------------

const GLOB_PATTERN_MAX = 512;

function parseCharClass(pattern, start) {
  let i = start;
  let negate = false;
  if (pattern[i] === '!' || pattern[i] === '^') { negate = true; i += 1; }
  const items = [];
  while (i < pattern.length && pattern[i] !== ']') {
    const ch = pattern[i];
    if (pattern[i + 1] === '-' && i + 2 < pattern.length && pattern[i + 2] !== ']') {
      const from = ch;
      const to = pattern[i + 2];
      if (from.charCodeAt(0) > to.charCodeAt(0)) return null;
      items.push({ from, to });
      i += 3;
    } else {
      items.push({ from: ch, to: ch });
      i += 1;
    }
  }
  if (i >= pattern.length) return null;
  const matcher = (c) => {
    const cl = c.toLowerCase();
    const cu = c.toUpperCase();
    const hit = items.some((it) => (cl >= it.from && cl <= it.to) || (cu >= it.from && cu <= it.to));
    return negate ? !hit : hit;
  };
  return { matcher, next: i + 1 };
}

function tokenizeGlob(pattern) {
  const tokens = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') { tokens.push({ t: 'star' }); i += 1; }
    else if (ch === '?') { tokens.push({ t: 'any' }); i += 1; }
    else if (ch === '[') {
      const cls = parseCharClass(pattern, i + 1);
      if (cls) { tokens.push({ t: 'class', matcher: cls.matcher }); i = cls.next; }
      else { tokens.push({ t: 'lit', ch: '[' }); i += 1; }
    } else {
      tokens.push({ t: 'lit', ch });
      i += 1;
    }
  }
  return tokens;
}

function tokenMatchesChar(tok, ch) {
  if (tok.t === 'lit') return tok.ch.toLowerCase() === ch.toLowerCase();
  if (tok.t === 'any') return true;
  if (tok.t === 'class') return tok.matcher(ch);
  return false;
}

function globMatch(tokens, text) {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starSi = -1;
  const n = tokens.length;
  const m = text.length;
  while (si < m) {
    if (ti < n && tokens[ti].t === 'star') {
      starTi = ti; starSi = si; ti += 1;
    } else if (ti < n && tokenMatchesChar(tokens[ti], text[si])) {
      ti += 1; si += 1;
    } else if (starTi !== -1) {
      ti = starTi + 1; starSi += 1; si = starSi;
    } else {
      return false;
    }
  }
  while (ti < n && tokens[ti].t === 'star') ti += 1;
  return ti === n;
}

// R2-REQ-2：折叠重复斜杠与 `/./`（保留 URL 的 `://`）
function normalizeSecretPathSlashes(s) {
  return String(s ?? '')
    .replace(/([^:])\/{2,}/g, '$1/')
    .replace(/^\/{2,}/, '/')
    .replace(/\/(?:\.\/)+/g, '/');
}

// 十二轮扩 B：仅将代码字符串末段「纯否定字符类 + 量词（含转义字母）」退化为 `*`，保留目录前缀继续参与 globHits
const PURE_REGEX_SEGMENT = /^\[\^[^\]]*\\[sSdDwWnrtbBpP][^\]]*\][*+?]*$/;
const PURE_SINGLE_LETTER_WILDCARD_RE = /^\*+[A-Za-z]$/;
const SHORT_MULTIPLY_RE = /^[A-Za-z0-9]\*[A-Za-z0-9]$/;

function regexSegmentAsWildcard(s) {
  const raw = String(s ?? '');
  if (!raw) return null;
  if (/^[A-Za-z]:\\/.test(raw) || /^\.{1,2}\\./.test(raw) || /\\[sSdDwWbBnrt]\\/.test(raw)) return null;
  const str = normalizeSecretPathSlashes(raw);
  const slash = str.lastIndexOf('/');
  return PURE_REGEX_SEGMENT.test(str.slice(slash + 1)) ? `${str.slice(0, slash + 1)}*` : null;
}

function globHits(bare) {
  const norm = normalizeSecretPathSlashes(bare);
  if (!/[*?[]/.test(norm)) return false;
  if (norm.length > GLOB_PATTERN_MAX) return false;
  const tokens = tokenizeGlob(norm);
  if (
    tokens.some((t) => t.t === 'lit' || t.t === 'class') &&
    TYPICAL_SECRET_NAMES.some((name) => globMatch(tokens, name))
  ) {
    return true;
  }
  const slash = norm.lastIndexOf('/');
  if (slash === -1) return false;
  const filename = norm.slice(slash + 1);
  const fnTokens = tokenizeGlob(filename);
  // 1. 敏感目录 + 文件双段匹配（捕获 .a[w]s/*、~/.ssh/*、.docker/*、.kube/*、.gnupg/*，大小写不敏感，不误伤 *.json）
  const prevSlash = norm.lastIndexOf('/', slash - 1);
  const dirSeg = norm.slice(prevSlash + 1, slash);
  if (dirSeg) {
    const dirTokens = tokenizeGlob(dirSeg);
    if (dirTokens.some((t) => t.t === 'lit' || t.t === 'class')) {
      for (const [secDir, secFile] of TYPICAL_SECRET_DIRS) {
        if (globMatch(dirTokens, secDir) && globMatch(fnTokens, secFile)) {
          return true;
        }
      }
    }
  }
  // 2. 末段文件名匹配（./config/.en* 等）
  if (!fnTokens.some((t) => t.t === 'lit' || t.t === 'class')) return false;
  return TYPICAL_SECRET_NAMES.some((name) => globMatch(fnTokens, name.slice(name.lastIndexOf('/') + 1)));
}

function colonSuffixHits(bare, skipGlob = false) {
  const idx = bare.lastIndexOf(':');
  if (idx === -1) return false;
  if (bare.slice(idx + 1, idx + 3) === '//') return false;
  const suffix = normalizeSecretPathSlashes(bare.slice(idx + 1));
  if (!suffix) return false;
  return SECRET_PATH.test(suffix) || (!skipGlob && globHits(suffix));
}

function shellWordText(t) {
  let out = '';
  let q = null;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (q === "'") { if (ch === "'") q = null; else out += ch; continue; }
    if (ch === '\\' && i + 1 < t.length) { out += t[i + 1]; i += 1; continue; }
    if (ch === '"') { q = q === '"' ? null : '"'; continue; }
    if (ch === "'" && !q) { q = "'"; continue; }
    out += ch;
  }
  return out;
}

function winWordPosix(t) {
  let out = '';
  let q = null;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (q) {
      if (ch === q) q = null;
      else out += (ch === '\\' ? '/' : ch);
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    out += (ch === '\\' ? '/' : ch);
  }
  return out;
}

function codeStringHits(s) {
  const str = String(s ?? '');
  if (!str) return false;
  if (SHORT_MULTIPLY_RE.test(str)) return false;
  const normStr = normalizeSecretPathSlashes(str);
  const normPosix = normalizeSecretPathSlashes(str.replace(/\\/g, '/'));
  if (SECRET_PATH.test(normStr) || SECRET_PATH.test(normPosix)) return true;
  const wild = regexSegmentAsWildcard(str);
  if (wild !== null) {
    return globHits(wild) || globHits(wild.replace(/\\/g, '/'));
  }
  return globHits(normStr) || globHits(normPosix);
}

const BARE_PROP_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*\.key$/i;
const BARE_PROP_ASSIGN_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*=[A-Za-z_$][A-Za-z0-9_$]*\.key$/i;

function findSinglePathHit(candidate, wildCandidate = null, ignoreBarePropertyKey = false) {
  if (!candidate) return null;
  if (ignoreBarePropertyKey && (BARE_PROP_KEY_RE.test(candidate) || BARE_PROP_ASSIGN_KEY_RE.test(candidate))) return null;
  const normCand = normalizeSecretPathSlashes(candidate);
  const noFrag = normCand.includes('#') && !normCand.startsWith('#') ? normCand.split('#')[0] : normCand;
  const globTarget = wildCandidate !== null ? normalizeSecretPathSlashes(wildCandidate) : normCand;
  const globNoFrag = wildCandidate !== null ? globTarget : noFrag;
  if (
    SECRET_PATH.test(normCand) ||
    SECRET_PATH.test(noFrag) ||
    globHits(globTarget) ||
    (globNoFrag !== globTarget && globHits(globNoFrag))
  ) {
    return candidate;
  }
  if (colonSuffixHits(normCand) || (noFrag !== normCand && colonSuffixHits(noFrag))) return candidate;
  const eq = noFrag.indexOf('=');
  if (eq > 0) {
    const val = noFrag.slice(eq + 1);
    const wildVal = wildCandidate !== null && globTarget.includes('=')
      ? globTarget.slice(globTarget.indexOf('=') + 1)
      : val;
    if (SECRET_PATH.test(val) || globHits(wildVal)) return candidate;
  }
  // REQ-9 + R2-REQ-6: 识别 query 字符串末段/任意参数值中的密钥路径（已剥离 #fragment）
  const qIdx = noFrag.indexOf('?');
  if (qIdx >= 0) {
    for (const part of noFrag.slice(qIdx + 1).split('&')) {
      const peq = part.indexOf('=');
      const pval = peq >= 0 ? part.slice(peq + 1) : part;
      if (pval && (SECRET_PATH.test(pval) || globHits(pval))) {
        return candidate;
      }
    }
  }
  return null;
}

function findTokenHit(raw, scanNested, opts = {}) {
  const { codeCtx = false, ignoreBarePropertyKey = false } = opts;
  const t = raw.replace(/^[0-9]*<{1,3}/, '').replace(/^@/, '');
  const posixEscaped = shellWordText(t);
  const winPosix = winWordPosix(t);
  const quoted = t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0];
  const rawInner = quoted ? t.slice(1, -1) : t;

  let wildPosix = null;
  let wildWin = null;
  if (codeCtx) {
    if (
      PURE_SINGLE_LETTER_WILDCARD_RE.test(posixEscaped) ||
      PURE_SINGLE_LETTER_WILDCARD_RE.test(rawInner) ||
      SHORT_MULTIPLY_RE.test(posixEscaped) ||
      SHORT_MULTIPLY_RE.test(rawInner)
    ) {
      wildPosix = '*';
      wildWin = '*';
    } else {
      const w = regexSegmentAsWildcard(rawInner);
      if (w !== null) {
        wildPosix = shellWordText(w);
        wildWin = winWordPosix(w);
      }
    }
  }

  const directHit = findSinglePathHit(posixEscaped, wildPosix, ignoreBarePropertyKey && !quoted);
  if (directHit !== null) return directHit;
  if (winPosix !== posixEscaped) {
    const winHit = findSinglePathHit(winPosix, wildWin, ignoreBarePropertyKey && !quoted);
    if (winHit !== null) return winHit;
  }
  if (!scanNested) return null;
  for (const m of rawInner.matchAll(/'([^']*)'|"([^"]*)"/g)) {
    const s = m[1] === undefined ? m[2] : m[1];
    if (codeStringHits(s)) return s;
  }
  return null;
}

function tokenHits(raw, scanNested, opts = {}) {
  return findTokenHit(raw, scanNested, opts) !== null;
}

function isNestedQuoteVerb(verb, tokens, vi) {
  const lower = verb.toLowerCase();
  if (INTERPRETER_VERBS.has(lower) || PYTHON_VERB.test(lower)) return true;
  return shellCPayloadIndex(verb, tokens, vi) !== -1;
}

function gitSubcommandIndex(tokens, vi) {
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const bare = tokens[i].replace(/["']/g, '');
    if (!bare.startsWith('-')) return i;
  }
  return -1;
}

function isAllowedVerb(verb, tokens, vi, state = {}) {
  const lower = verb.toLowerCase();
  const impMeta = Boolean(state.impersonatesMetadata);
  const impCopy = Boolean(state.impersonatesCopyMove);
  // 注意：POSIX type 在 Windows CMD/PowerShell 中是文件内容读取命令（同 cat），绝不进 METADATA_VERBS！
  if (!impMeta && METADATA_VERBS.has(verb)) return true;
  if (!impMeta && verb === 'find') {
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const bare = unquote(tokens[i]);
      if (FIND_DANGEROUS_FLAGS.test(bare)) return false;
    }
    return true;
  }
  if (lower === 'test-path' && !impCopy && !impMeta) return true;
  if (lower === 'git' || lower === 'git.exe') {
    const subIdx = gitSubcommandIndex(tokens, vi);
    if (subIdx === -1) return false;
    const sub = tokens[subIdx].replace(/["']/g, '');
    if (!GIT_METADATA_SUBCOMMANDS.has(sub)) return false;
    if (sub === 'log' && gitLogHasContentFlag(tokens, subIdx)) return false;
    return true;
  }
  return false;
}

function copyMoveSampleTargetIndex(seg, tokens, vi, isPowerShellCmdlet = false) {
  if (COPY_MOVE_SEG_META.test(seg)) return -1;
  if (/\\-/.test(seg)) return -1;
  if (isPowerShellCmdlet) {
    let namedSrcIdx = -1;
    let namedDstIdx = -1;
    const posIndices = [];
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const rawTok = tokens[i];
      if (rawTok.startsWith('-')) {
        const flag = rawTok.toLowerCase();
        if (flag === '-path' || flag === '-literalpath' || flag === '-lp') {
          if (namedSrcIdx !== -1 || i + 1 >= tokens.length || tokens[i + 1].startsWith('-')) return -1;
          namedSrcIdx = i + 1;
          i += 1;
          continue;
        }
        if (flag === '-destination' || flag === '-dest') {
          if (namedDstIdx !== -1 || i + 1 >= tokens.length || tokens[i + 1].startsWith('-')) return -1;
          namedDstIdx = i + 1;
          i += 1;
          continue;
        }
        if (flag === '-force' || flag === '-recurse') continue;
        return -1;
      }
      posIndices.push(i);
    }
    let srcIdx = namedSrcIdx;
    let dstIdx = namedDstIdx;
    let p = 0;
    if (srcIdx === -1 && p < posIndices.length) srcIdx = posIndices[p++];
    if (dstIdx === -1 && p < posIndices.length) dstIdx = posIndices[p++];
    if (p !== posIndices.length || srcIdx === -1 || dstIdx === -1) return -1;
    const src = tokens[srcIdx].replace(/["']/g, '');
    if (!COPY_MOVE_SAMPLE_SRC.test(src) || tokenHits(tokens[srcIdx], false)) return -1;
    return dstIdx;
  }
  const operands = [];
  for (let i = vi + 1; i < tokens.length; i += 1) {
    if (tokens[i].startsWith('-')) {
      if (!COPY_MOVE_FLAG.test(tokens[i])) return -1;
      continue;
    }
    operands.push(i);
  }
  if (operands.length !== 2) return -1;
  const src = tokens[operands[0]].replace(/["']/g, '');
  if (!COPY_MOVE_SAMPLE_SRC.test(src) || tokenHits(tokens[operands[0]], false)) return -1;
  return operands[1];
}

// 十二轮扩 C：tar 紧贴 -T / -X 文件清单（-T.env / -X.env / -czT.env）单独截取判定
const TAR_GLUED_LIST = /^-[A-Za-z0-9]*?[TX]/;
function tarGluedFileHit(tokens, vi) {
  let seen = false;
  for (let i = vi; i < tokens.length; i += 1) {
    const bare = shellWordText(tokens[i]);
    if (!seen) {
      const base = bare.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.exe$/, '');
      seen = base === 'tar';
      continue;
    }
    const m = TAR_GLUED_LIST.exec(bare);
    if (m === null || m[0].length === bare.length) continue;
    const rest = normalizeSecretPathSlashes(bare.slice(m[0].length));
    if (rest.length > GLOB_PATTERN_MAX || SECRET_PATH.test(rest) || globHits(rest) || colonSuffixHits(rest)) {
      return rest;
    }
  }
  return null;
}

// 十二轮扩 C：rsync / tar 选项前缀区白名单（仅前缀区允许跳过朴素 --exclude 值；遇位置参数/未知选项/非 inertWord 即停）
function archiveTokensToCheck(seg, tokens, vi, baseVerb) {
  if (EXOTIC_SPACE.test(seg) || !tokens.slice(0, vi).every(inertWord)) return tokens;
  const opt = ARCHIVE_OPTIONS[baseVerb];
  if (!opt) return tokens;
  const skip = new Set();
  let i = vi + 1;
  if (baseVerb === 'tar' && i < tokens.length && /^[A-Za-z]+$/.test(tokens[i])) {
    if (TAR_KEY_NOARG.test(tokens[i])) i += 1;
    else if (TAR_KEY_FILE.test(tokens[i]) && i + 1 < tokens.length && inertWord(tokens[i + 1])) i += 2;
    else return tokens;
  }
  while (i < tokens.length && inertWord(tokens[i])) {
    const raw = tokens[i];
    if (raw === '--exclude' || opt.argLong.has(raw) || opt.argShort.test(raw)) {
      if (i + 1 >= tokens.length || !inertWord(tokens[i + 1])) break;
      if (raw === '--exclude') skip.add(i + 1);
      i += 2;
    } else if (raw.startsWith('--exclude=')) {
      skip.add(i);
      i += 1;
    } else if (/^--[A-Za-z0-9][A-Za-z0-9-]*=/.test(raw) || opt.noArgLong.has(raw) || opt.noArgShort.test(raw)) {
      i += 1;
    } else {
      break;
    }
  }
  return skip.size === 0 ? tokens : tokens.filter((_, idx) => !skip.has(idx));
}

function grepTokensToCheck(tokens, vi) {
  const toCheck = [];
  let patternHandled = false;
  let optionsEnded = false;
  let i = vi + 1;
  while (i < tokens.length) {
    const raw = tokens[i];
    const bare = raw.replace(/["']/g, '');
    if (!optionsEnded && bare === '--') {
      optionsEnded = true;
      i += 1;
      if (!patternHandled && i < tokens.length) {
        patternHandled = true;
        i += 1;
      }
      continue;
    }
    if (!optionsEnded && (bare === '-e' || bare === '--regexp')) {
      patternHandled = true;
      i += 2;
      continue;
    }
    if (!optionsEnded && /^--regexp=/.test(bare)) {
      patternHandled = true;
      i += 1;
      continue;
    }
    if (!optionsEnded && (bare === '-f' || bare === '--file')) {
      patternHandled = true;
      toCheck.push(raw);
      i += 1;
      continue;
    }
    if (!optionsEnded && bare.startsWith('-')) {
      toCheck.push(raw);
      i += 1;
      continue;
    }
    if (!patternHandled) {
      patternHandled = true;
      i += 1;
      continue;
    }
    toCheck.push(raw);
    i += 1;
  }
  return toCheck;
}

function isFullyQuoted(t) {
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0];
}

function isCommandCarrier(verb, tokens, vi) {
  const lower = verb.toLowerCase();
  if (SINGLE_CARRIER_VERBS.has(verb) || SINGLE_CARRIER_VERBS.has(lower)) return true;
  if (verb === 'su') return tokens.some((t) => t.replace(/["']/g, '') === '-c');
  if (shellCPayloadIndex(verb, tokens, vi) !== -1) return true;
  const subs = TWO_LEVEL_CARRIER_SUBS[lower];
  if (!subs) return false;
  const next = tokens[vi + 1] ? tokens[vi + 1].replace(/["']/g, '').toLowerCase() : null;
  return next !== null && subs.has(next);
}

// ---------------------------------------------------------------------------
// Escaped whitespace normalization (REQ-4) & pipeline analysis (REQ-1, REQ-2)
// ---------------------------------------------------------------------------

// R2-REQ-4 + R3-REQ-1：仅用于管道接 shell 与 heredoc 载荷，绝不跳过 [...] 字符类，同时归一 \0 并放开 . / : 前缀（拦截 `cat .\t.env` 与 `printf '.env\0'`）
function normalizeEscapedWhitespace(s) {
  const str = String(s ?? '');
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length && /[nrt0]/.test(str[i + 1])) {
      const prev = i > 0 ? str[i - 1] : '';
      const nextAfter = str[i + 2] || '';
      const isWinDirSeg = nextAfter === '/' || (nextAfter === '\\' && !/[nrt0]/.test(str[i + 3] || ''));
      if (prev !== '\\' && !isWinDirSeg) {
        let hasLineBreak = str[i + 1] === 'n' || str[i + 1] === 'r';
        let k = i + 2;
        while (
          k + 1 < str.length &&
          str[k] === '\\' &&
          /[nrt0]/.test(str[k + 1]) &&
          !(str[k + 2] === '/' || (str[k + 2] === '\\' && !/[nrt0]/.test(str[k + 3] || '')))
        ) {
          if (str[k + 1] === 'n' || str[k + 1] === 'r') hasLineBreak = true;
          k += 2;
        }
        out += hasLineBreak ? '\n' : ' ';
        i = k - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const SAFE_FOREACH_PROPS = new Set([
  'name', 'fullname', 'basename', 'extension', 'directory', 'directoryname',
  'length', 'exists', 'attributes', 'mode', 'lastwritetime', 'creationtime',
]);

function extractBraceBlocks(s) {
  const blocks = [];
  let q = null;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < s.length) { i += 1; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '$' && s[i + 1] === '{') {
      const vm = /^\$\{[A-Za-z_][A-Za-z0-9_:]*\}/.exec(s.slice(i));
      if (vm) { i += vm[0].length - 1; continue; }
    }
    if (ch === '{') {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        blocks.push(s.slice(start, i));
        start = -1;
      }
    }
  }
  return blocks;
}

function substitutionEnd(cmd, start, backtick) {
  if (backtick) {
    for (let i = start; i < cmd.length; i += 1) {
      if (cmd[i] === '\\') { i += 1; continue; }
      if (cmd[i] === '`') return i;
    }
    return -1;
  }
  let depth = 1;
  let q = null;
  for (let i = start; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function extractInlineSubstitutions(s) {
  const subs = [];
  let q = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (ch === '$' && s[i + 1] === '(') {
      const start = i + 2;
      const end = substitutionEnd(s, start, false);
      subs.push(s.slice(start, end === -1 ? s.length : end));
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === '`') {
      const start = i + 1;
      const end = substitutionEnd(s, start, true);
      if (end !== -1) {
        subs.push(s.slice(start, end));
        i = end;
        continue;
      }
    }
    if (q === '"') { if (ch === '"') q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
  }
  return subs;
}

function isHeredocInterpreterVerb(lowerVerb) {
  return HEREDOC_INTERPRETERS.has(lowerVerb) || PYTHON_VERB.test(lowerVerb);
}

function xargsTargetVerbs(tokens, vi) {
  const verbs = [];
  let i = vi + 1;
  while (i < tokens.length) {
    const bare = unquote(tokens[i]);
    if (bare === '--') { i += 1; break; }
    if (XARGS_VALUE_OPTS.has(bare)) { i += 2; continue; }
    if (bare.startsWith('-')) { i += 1; continue; }
    break;
  }
  if (i < tokens.length) {
    // R2-REQ-3: 对 xargs/parallel 下游真实子命令调用 unwrapSegmentVerb 剥离 command/env/sudo/nohup/exec/nice/timeout 包装器
    const tailStr = tokens.slice(i).join(' ');
    const unwrapped = unwrapSegmentVerb(tailStr);
    if (unwrapped.verb) {
      verbs.push({
        verb: unwrapped.verb,
        idx: i + unwrapped.vi,
        tokens: unwrapped.tokens,
        innerVi: unwrapped.vi,
      });
    } else {
      const bare = unquote(tokens[i]);
      verbs.push({
        verb: bare.replace(/^.*[/\\]/, ''),
        idx: i,
        tokens,
        innerVi: i,
      });
    }
  }
  return verbs;
}

function isShellOrExecDownstream(seg) {
  const { lower, tokens, vi } = unwrapSegmentVerb(seg);
  if (!lower) return false;
  if (SHELL_EXEC_VERBS.has(lower)) return true;
  if (lower === 'awk' || lower === 'gawk' || lower === 'mawk' || lower === 'nawk' || lower === 'sed') return true;
  if (isHeredocInterpreterVerb(lower)) return true;
  if (lower === 'xargs' || lower === 'parallel') {
    const targets = xargsTargetVerbs(tokens, vi);
    // R2-REQ-3: 零参 parallel 直接将 stdin 每行当作 shell 命令执行
    if (lower === 'parallel' && targets.length === 0) return true;
    for (const tv of targets) {
      const tl = tv.verb.toLowerCase();
      if (SHELL_EXEC_VERBS.has(tl) || tl === 'awk' || tl === 'gawk' || tl === 'mawk' || tl === 'nawk' || tl === 'sed' || isHeredocInterpreterVerb(tl)) {
        return true;
      }
    }
  }
  return false;
}

function laterSegmentPipesToShell(segs, idx) {
  for (let j = idx + 1; j < segs.length; j += 1) {
    if (isShellOrExecDownstream(segs[j])) return segs[j];
  }
  return null;
}

function foreachScriptTriggers(body, depth = 0, state = {}) {
  if (depth > 3) return false;
  if (/\[[^\]]+\]::|\.\s*(?:OpenRead|OpenText|ReadAllText|ReadAllBytes|ReadAllLines)\b/i.test(body)) {
    return true;
  }
  if (RULES.some((r) => r.re.test(body))) return true;
  for (const sub of extractInlineSubstitutions(body)) {
    if (foreachScriptTriggers(sub, depth + 1, state)) return true;
  }
  for (const seg of splitSimple(body)) {
    let s = stripWrappers(seg).trim();
    s = s.replace(/^(?:\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*|[A-Za-z_][A-Za-z0-9_]*=\S*\s+|&\s+)+/i, '').trim();
    if (!s) continue;
    const stoks = splitTokens(s);
    if (!stoks.length) continue;
    const sverb = stoks[0].replace(/["']/g, '').replace(/^.*[/\\]/, '');
    const slower = sverb.toLowerCase();
    if (slower === 'foreach-object' || slower === '%') {
      if (laterSegmentTriggersBlock(s, depth + 1, state)) return true;
      continue;
    }
    if (!isAllowedVerb(sverb, stoks, 0, state)) return true;
  }
  return false;
}

function laterSegmentTriggersBlock(seg, depth = 0, state = {}) {
  if (depth > 3) return false;
  const { lower, tokens, vi } = unwrapSegmentVerb(seg);
  if (!lower) return false;
  if (SHELL_EXEC_VERBS.has(lower) || PIPE_STDIN_READ_VERBS.has(lower) || isHeredocInterpreterVerb(lower)) {
    return true;
  }
  if (lower === 'foreach-object' || lower === '%') {
    const blocks = extractBraceBlocks(seg);
    if (blocks.length === 0) {
      for (let i = vi + 1; i < tokens.length; i += 1) {
        const bare = tokens[i].replace(/["']/g, '');
        if (bare.startsWith('-')) continue;
        if (!SAFE_FOREACH_PROPS.has(bare.toLowerCase()) && !isAllowedVerb(bare, tokens, i, state)) return true;
      }
      return false;
    }
    return blocks.some((b) => foreachScriptTriggers(b, depth + 1, state));
  }
  if (lower !== 'xargs' && lower !== 'parallel') return false;
  const targets = xargsTargetVerbs(tokens, vi);
  if (lower === 'parallel' && targets.length === 0) return true;
  for (const tv of targets) {
    if (!isAllowedVerb(tv.verb, tv.tokens || tokens, tv.innerVi ?? tv.idx, state)) return true;
  }
  return false;
}

function splitChains(cmd) {
  const chains = [];
  let chain = [];
  let cur = '';
  let q = null;
  let braceDepth = 0;
  const endSeg = () => { chain.push(cur); cur = ''; };
  const endChain = () => { endSeg(); chains.push(chain); chain = []; };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1];
        i += 1;
        continue;
      }
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '$' && cmd[i + 1] === '{') {
      const vm = /^\$\{[A-Za-z_][A-Za-z0-9_:]*\}/.exec(cmd.slice(i));
      if (vm) {
        cur += vm[0];
        i += vm[0].length - 1;
        continue;
      }
    }
    if (ch === '{') {
      if (braceDepth === 0 && cur.trim() === '') endChain();
      else { braceDepth += 1; cur += ch; }
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) { braceDepth -= 1; cur += ch; }
      else endChain();
      continue;
    }
    if (braceDepth > 0) { cur += ch; continue; }
    if (ch === '$' && cmd[i + 1] === '(') { endChain(); i += 1; continue; }
    if (ch === '|' && cmd[i + 1] === '|') { endChain(); i += 1; continue; }
    // REQ-1: 识别 `|&`（stderr+stdout 管道），不断链、作为同一管道链的下一段
    if (ch === '|' && cmd[i + 1] === '&') { endSeg(); i += 1; continue; }
    if (ch === '&' && cmd[i + 1] === '&') { endChain(); i += 1; continue; }
    if (ch === '|') { endSeg(); continue; }
    if (/[;&\n`()]/.test(ch)) { endChain(); continue; }
    cur += ch;
  }
  endChain();
  return chains
    .map((segs) => segs.map((s) => s.trim()).filter(Boolean))
    .filter((segs) => segs.length > 0);
}

// ---------------------------------------------------------------------------
// 12-round heredoc lifting + body literal/raw-secret/raw-glob safety nets
// ---------------------------------------------------------------------------

const HEREDOC_OP = /<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_-]*))(?=$|[ \t;&|<>()])/y;
const SIMPLE_SUBST = /\$\([A-Za-z0-9_ ./:=@%+,-]*\)/y;
const SIMPLE_PARAM = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/y;
const SHELL_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'coproc', '[[', ']]',
]);
const CONTROL_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const REDIRECT_TARGET = /^(&[0-9-]|[A-Za-z0-9_./:@%+,=~-]+)$/;

function heredocOwnerVerb(prefix) {
  if (/[<>`#\\]|\$\(/.test(prefix)) return null;
  const tokens = splitTokens(prefix);
  let vi = 0;
  for (let guard = 0; guard < 8 && vi < tokens.length; guard += 1) {
    const w = tokens[vi];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      if (!inertWord(w)) return null;
      vi += 1;
    } else if (w === 'sudo' || w === 'nohup' || w === 'env') vi += 1;
    else if (w === 'nice') vi += tokens[vi + 1] === '-n' && /^[0-9]+$/.test(tokens[vi + 2] || '') ? 3 : 1;
    else if (w === 'timeout' && /^[0-9]+[smhd]?$/.test(tokens[vi + 1] || '')) vi += 2;
    else break;
  }
  const verb = tokens[vi];
  if (verb === undefined) return null;
  const python = PYTHON_VERB.test(verb);
  if (!python && !HEREDOC_INTERPRETERS.has(verb)) return null;
  const flags = HEREDOC_NOCODE_FLAGS[python ? 'python' : verb];
  for (let i = vi + 1; i < tokens.length; i += 1) {
    if (tokens[i] === '-') return verb;
    if (flags === undefined || !flags.has(tokens[i])) return null;
  }
  return verb;
}

function headerPipesToShellOrCarrier(restOfLine) {
  let q = null;
  for (let i = 0; i < restOfLine.length; i += 1) {
    const ch = restOfLine[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (q === '"') {
      if (ch === '\\' && i + 1 < restOfLine.length) { i += 1; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (ch === '\\' && i + 1 < restOfLine.length) { i += 1; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(restOfLine[i - 1]))) break;
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === ';' || (ch === '&' && restOfLine[i + 1] === '&') || (ch === '|' && restOfLine[i + 1] === '|')) {
      break;
    }
    if (ch === '|') {
      // REQ-1: 跳过 `|&` 的 `&`
      const nextStart = restOfLine[i + 1] === '&' ? i + 2 : i + 1;
      let end = restOfLine.length;
      let q2 = null;
      for (let j = nextStart; j < restOfLine.length; j += 1) {
        const c2 = restOfLine[j];
        if (q2 === "'") { if (c2 === "'") q2 = null; continue; }
        if (q2 === '"') {
          if (c2 === '\\' && j + 1 < restOfLine.length) { j += 1; continue; }
          if (c2 === '"') q2 = null;
          continue;
        }
        if (c2 === '\\' && j + 1 < restOfLine.length) { j += 1; continue; }
        if (c2 === '"' || c2 === "'") { q2 = c2; continue; }
        if (/[;|&)#}]/.test(c2)) { end = j; break; }
      }
      const nextSeg = restOfLine.slice(nextStart, end).trim();
      // 跨行悬空管道（如 `python3 - <<'PY' |\n...\nPY\nsh`）一律视为管道进 shell
      if (!nextSeg) return true;
      const nextVerb = unwrapSegmentVerb(nextSeg).lower.replace(/\.exe$/, '');
      if (SHELL_PIPE_TARGETS.has(nextVerb) || isHeredocInterpreterVerb(nextVerb)) return true;
      if (restOfLine[i + 1] === '&') i += 1;
    }
  }
  return false;
}

function heredocTailOk(rest) {
  const segs = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '<' || ch === '$') return false;
    if (ch === ';') break;
    if (ch === '&') {
      if (rest[i + 1] !== '>' && rest[i - 1] !== '>') break;
    } else if (ch === '|') {
      if (rest[i + 1] === '|') break;
      if (rest[i + 1] === '&') i += 1;
      segs.push(cur); cur = '';
      continue;
    }
    cur += ch;
  }
  if (q !== null) return false;
  segs.push(cur);
  for (let s = 0; s < segs.length; s += 1) {
    const tokens = splitTokens(segs[s]);
    if (s > 0 && (tokens.length === 0 || !HEREDOC_FILTERS.has(tokens[0]))) return false;
    for (let k = s > 0 ? 1 : 0; k < tokens.length; k += 1) {
      const m = /^(?:[12]?>>?|&>>?)(.*)$/.exec(tokens[k]);
      if (!m) {
        if (s === 0) return false;
        continue;
      }
      if (m[1] === '') k += 1;
      const target = m[1] === '' ? tokens[k] : m[1];
      if (target === undefined || !REDIRECT_TARGET.test(target) || /^\/(dev\/(tcp|udp)|proc)\//.test(target)) return false;
    }
  }
  return true;
}

function liftHeredocs(cmd, allowInterpreter) {
  if (!cmd.includes('<<') && !cmd.includes('#')) return { shell: cmd, docs: [], loose: '' };
  const lines = cmd.split('\n');
  const out = [];
  const docs = [];
  let q = null;
  let looseFrom = -1;
  let taint = !allowInterpreter || CONTROL_CHAR.test(cmd) || LONE_SURROGATE.test(cmd);
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const pending = [];
    const lineClean = q === null && !EXOTIC_SPACE.test(line);
    let outLine = '';
    let segStart = 0;
    let pipeHasDoc = false;
    let hasHash = false;
    let word = '';
    let plain = true;
    const endWord = () => {
      if (plain && SHELL_KEYWORDS.has(word)) taint = true;
      word = '';
      plain = true;
    };
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q === "'") { outLine += ch; if (ch === "'") q = null; continue; }
      if (ch === '\\' || ch === '`') taint = true;
      else if (ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{' || line[i + 1] === '[')) {
        const re = line[i + 1] === '(' ? SIMPLE_SUBST : SIMPLE_PARAM;
        re.lastIndex = i;
        const m = re.exec(line);
        if (m) { outLine += m[0]; word += m[0]; i += m[0].length - 1; continue; }
        taint = true;
      }
      if (q === '"') { outLine += ch; if (ch === '"') q = null; continue; }
      if (ch === '"' || ch === "'") {
        if (ch === "'" && line[i - 1] === '$') taint = true;
        q = ch; plain = false; outLine += ch;
        continue;
      }
      if (ch === '#') {
        hasHash = true;
        if (i === 0 || ' \t;&|()<>'.includes(line[i - 1])) {
          outLine += line.slice(i).replace(/["']/g, '');
          break;
        }
      }
      if (ch === '<' && line[i + 1] === '<') {
        endWord();
        if (line[i + 2] === '<') {
          if (line[i + 3] === '<') taint = true;
          outLine += '<<<'; i += 2;
          continue;
        }
        HEREDOC_OP.lastIndex = i;
        const m = HEREDOC_OP.exec(line);
        if (!m) { taint = true; if (looseFrom === -1) looseFrom = li + 1; outLine += '<<'; i += 1; continue; }
        const ownerSlice = line.slice(segStart, i);
        const restAfterOp = line.slice(i + m[0].length);
        const rawOwner = unwrapSegmentVerb(ownerSlice).verb;
        const pipesToShell = headerPipesToShellOrCarrier(restAfterOp);
        let verb = null;
        if (!taint && lineClean && !pipeHasDoc && (line[i - 1] === ' ' || line[i - 1] === '\t')) {
          const owner = heredocOwnerVerb(ownerSlice);
          if (owner !== null && heredocTailOk(restAfterOp)) verb = owner;
        }
        pipeHasDoc = true;
        pending.push({
          delim: m[2] ?? m[3] ?? m[4] ?? m[5],
          quoted: m[5] === undefined,
          strip: m[1] === '-',
          verb,
          ownerVerb: rawOwner || verb || '',
          pipesToShell,
        });
        outLine += ' ';
        i += m[0].length - 1;
        continue;
      }
      if (ch === '(' || ch === ')' || ch === '{' || ch === '}') taint = true;
      if (ch === ';') { endWord(); segStart = i + 1; pipeHasDoc = false; }
      else if (ch === '&') {
        endWord();
        if (line[i + 1] === '&') { outLine += '&&'; i += 1; segStart = i + 1; pipeHasDoc = false; continue; }
        if (line[i + 1] !== '>' && line[i - 1] !== '>') { segStart = i + 1; pipeHasDoc = false; }
      } else if (ch === '|') {
        endWord();
        if (line[i + 1] === '|') { outLine += '||'; i += 1; segStart = i + 1; pipeHasDoc = false; continue; }
        if (line[i + 1] === '&') { outLine += '|&'; i += 1; segStart = i + 1; continue; }
        segStart = i + 1;
      } else if (' \t<>()'.includes(ch)) endWord();
      else word += ch;
      outLine += ch;
    }
    endWord();
    out.push(outLine);
    if (pending.length === 0) continue;
    if (q !== null) taint = true;
    for (const hd of pending) {
      if (taint || hasHash) hd.verb = null;
      const start = li + 1;
      let end = -1;
      let joined = false;
      for (let k = start; k < lines.length; k += 1) {
        const cmp = hd.strip ? lines[k].replace(/\r$/, '').replace(/^\t+/, '') : lines[k].replace(/\r$/, '');
        if (cmp === hd.delim) { end = k; break; }
        if (!hd.quoted && lines[k].replace(/\r$/, '').endsWith('\\')) joined = true;
      }
      if (end === -1 || joined) { taint = true; hd.verb = null; }
      const last = end === -1 ? lines.length : end;
      docs.push({
        verb: hd.verb,
        ownerVerb: hd.ownerVerb,
        quoted: hd.quoted,
        pipesToShell: hd.pipesToShell,
        body: lines.slice(start, last).join('\n'),
      });
      li = last;
    }
  }
  return { shell: out.join('\n'), docs, loose: looseFrom === -1 ? '' : lines.slice(looseFrom).join('\n') };
}

// 引号奇偶无关字面量扫描（REQ-7 + R2-REQ-1 + R3-REQ-1：覆盖 .env/id_rsa/*.pem/*.key/credentials/.docker/.kube/.gnupg/.npmrc/.git-credentials/.netrc//etc/shadow、JS /cat .env/[flags].source、Ruby/Perl %q/.env/ q/.env/ q#server.key#，放行 .env/bin）
const HEREDOC_LITERAL_PATH_SEG = "[^\\s'\"`(){}\\[\\],;<>|&]";
const RAW_SECRET_LITERAL = new RegExp(
  `(?:^|[^A-Za-z0-9_.)\\]}?!$-])((?:${HEREDOC_LITERAL_PATH_SEG}*\\/)?(?:\\.env(?:\\.[A-Za-z0-9_-]+)?|id_rsa[A-Za-z0-9_.-]*|id_ed25519[A-Za-z0-9_.-]*|[A-Za-z0-9_.-]+\\.(?:pem|ppk|p12|pfx)|\\.?credentials\\.json|\\.aws\\/credentials|\\.ssh\\/${HEREDOC_LITERAL_PATH_SEG}+|\\.docker\\/config\\.json|\\.kube\\/config|\\.gnupg\\/${HEREDOC_LITERAL_PATH_SEG}+|\\.npmrc|\\.git-credentials|\\.netrc|\\\/etc\\\/shadow|${HEREDOC_LITERAL_PATH_SEG}+\\/[A-Za-z0-9_.-]+\\.key))(?=$|[\\s'"\`)\\]},;<>|&\\\\:#!?*+^%~@=]|\\/(?:[gimsuydv]*\\.source\\b|(?![A-Za-z0-9_-])))`,
  'i',
);
const HEREDOC_DELIMITED_KEYFILE_RE =
  /['"`]([A-Za-z0-9_.-]+\.key)(?=['"`])/i;
// R3-REQ-1 + R4-REQ-1: 捕获 JS /server.key/[flags].source/.toString 与 /cat server.key/[flags].source 内的 *.key（不影响 event.key）
const JS_REGEX_SOURCE_KEY_RE =
  /\/(?:[^/\n]*?[\s'"`({[,=:<@\\/])?([A-Za-z0-9_.-]+\.key)(?=[/\s'"`)}\],;>])[^/\n]*\/[gimsuydv]*\.(?:source|toString)\b/i;
const DELIM_KEY_INNER_RE = /(?:^|[\s/\\'"`])([A-Za-z0-9_.-]+\.key)(?=$|[\s'"`)\]},;<>|&])/i;
const DELIM_PAIRS = { '(': ')', '[': ']', '{': '}', '<': '>' };
const DELIM_SCAN_MAX = 2048;

// R3-REQ-1 + R4-REQ-3 + R4-ADV-1: 线性跨行扫描 Ruby %[qQwWxX]<d>...<d> 与 Perl (q|qq|qw|qx)<d>...<d> 内的 *.key
// - 单字符裸 q<d> 必须匹配到闭合定界符（消除 q=self.key / const q=event.key; 误报）
// - 仅当 allowBareQ 为真（非 Python/Node 或 pipesToShell）时匹配裸 q(...) / q[...]（消除 JS q[event.key] 与 Python q(self.key) 误报）
function findDelimitedKeyfile(body, opts = {}) {
  const { allowBareQ = true } = opts;
  const re = /(%[qQwWxX]|\b(?:qq|qw|qx|q))([^\sA-Za-z0-9_])/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const op = m[1];
    const open = m[2];
    const isBareSingleQ = op === 'q';
    if (isBareSingleQ && !allowBareQ && (open === '(' || open === '[')) continue;
    const close = DELIM_PAIRS[open] || open;
    const start = m.index + m[0].length;
    const limit = Math.min(body.length, start + DELIM_SCAN_MAX);
    let end = -1;
    if (close !== open) {
      let depth = 1;
      for (let i = start; i < limit; i += 1) {
        if (body[i] === '\\' && i + 1 < limit) { i += 1; continue; }
        if (body[i] === open) depth += 1;
        else if (body[i] === close) {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
    } else {
      for (let i = start; i < limit; i += 1) {
        if (body[i] === '\\' && i + 1 < limit) { i += 1; continue; }
        if (body[i] === close) { end = i; break; }
      }
    }
    if (isBareSingleQ && end === -1) continue;
    const inner = body.slice(start, end === -1 ? limit : end);
    const km = DELIM_KEY_INNER_RE.exec(inner);
    if (km) return km[1];
    if (end !== -1) re.lastIndex = end + 1;
  }
  return null;
}

// REQ-7 + R2-REQ-2：引号奇偶无关敏感 glob 安全网（支持双斜杠/./ 与大小写不敏感，跳过单字母短算式 s*y / i*a，不误伤 *a 与 /api/v1/aksk/[^\s]*）
const RAW_SECRET_GLOB = new RegExp(
  '(?:^|[\\s\'"`({\\[,=:<@\\\\/])(' +
  '\\.en(?:\\*|\\?|[\\[][^\\]\\s]+[\\]])[A-Za-z0-9_.*?-]*' +
  '|\\.\\?[\\w?*]*v' +
  '|id_(?:rsa|ed25519)[*?\\[][A-Za-z0-9_.*?\\[\\]-]*' +
  '|\\*\\.(?:pem|ppk|p12|pfx|key)' +
  '|\\.(?:aws|ssh|docker|kube|gnupg)(?:\\/|\\/\\.\\/)+[*?\\[][^\\s\'"`)}\\],;>]*' +
  ')(?=$|[\\s\'"`)}\\],;>])',
  'i',
);

function findHeredocRawSecretLiteral(body, opts = {}) {
  const normBody = normalizeSecretPathSlashes(body);
  const inputs = normBody !== body ? [body, normBody] : [body];
  for (const s of inputs) {
    const m1 = RAW_SECRET_LITERAL.exec(s);
    if (m1) return m1[1];
    const m2 = HEREDOC_DELIMITED_KEYFILE_RE.exec(s);
    if (m2) return m2[1];
    const mJsKey = JS_REGEX_SOURCE_KEY_RE.exec(s);
    if (mJsKey) return mJsKey[1];
    const mDelimKey = findDelimitedKeyfile(s, opts);
    if (mDelimKey !== null) return mDelimKey;
    const m3 = RAW_SECRET_GLOB.exec(s);
    if (m3 && !SHORT_MULTIPLY_RE.test(m3[1])) return m3[1];
  }
  return null;
}

// 代码字符串字面量提取（对齐 cc-base codeLiterals + 保留嵌套模板与 f-string 提取；# 仅行首或空白后按注释切，不误截 /#/ 与 q#...#）
function codeLiterals(code, python) {
  const out = [];
  const push = (s) => {
    out.push(s);
    if (!/['"`]/.test(s)) return;
    for (const m of s.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)) {
      out.push(m[1] ?? m[2] ?? m[3]);
    }
  };
  const n = code.length;
  let i = 0;
  while (i < n) {
    const ch = code[i];
    if (python && ch === '#' && (i === 0 || /[\s;{}]/.test(code[i - 1]))) {
      let j = code.indexOf('\n', i);
      if (j === -1) j = n;
      push(code.slice(i + 1, j));
      i = j;
      continue;
    }
    if (ch !== "'" && ch !== '"' && ch !== '`') { i += 1; continue; }
    const triple = ch !== '`' && code[i + 1] === ch && code[i + 2] === ch;
    const multiline = triple || ch === '`';
    let j = i + (triple ? 3 : 1);
    let buf = '';
    while (j < n) {
      const c = code[j];
      if (c === '\\' && j + 1 < n) {
        if (code[j + 1] !== '\n') buf += c + code[j + 1];
        j += 2;
        continue;
      }
      if (c === '\n' && !multiline) break;
      if (c === ch && (!triple || (code[j + 1] === ch && code[j + 2] === ch))) break;
      buf += c;
      j += 1;
    }
    push(buf);
    i = j + (triple ? 3 : 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sanitized diagnostic preview (REQ-9: zero credential leak, TSV safe, <= 40 chars)
// ---------------------------------------------------------------------------

function sanitizeVerbLabel(verb) {
  const clean = String(verb ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/）/g, ')')
    .replace(/，/g, ',')
    .trim();
  const chars = [...clean];
  if (!chars.length) return 'unknown';
  return chars.length > 32 ? `${chars.slice(0, 29).join('')}...` : clean;
}

function sanitizeTriggerPreview(rawToken) {
  let s = String(rawToken ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .replace(/）/g, ')')
    .replace(/，/g, ',');
  if (!s) return '<empty>';
  // 1. R3-REQ-1: 线性单趟脱敏 URL userinfo（零 ReDoS，覆盖密码含 '@' 字符且不误伤路径中 '@'）
  s = s.replace(/:\/\/\S*/g, (u) => {
    const slash = u.indexOf('/', 3);
    const authEnd = slash === -1 ? u.length : slash;
    const at = u.lastIndexOf('@', authEnd - 1);
    return at === -1 ? u : `://<redacted>${u.slice(at)}`;
  });
  // 2. R2-REQ-6 + R3-REQ-1: 线性单趟脱敏无 scheme 的裸 user:pass@host（覆盖密码含 '@' 字符，防后半段凭据泄漏）
  s = s.replace(/(^|[\s=])([^\s]+)/g, (m, pfx, word) => {
    if (word.includes('://')) return m;
    const slash = word.indexOf('/');
    const headEnd = slash === -1 ? word.length : slash;
    const at = word.lastIndexOf('@', headEnd - 1);
    if (at <= 0) return m;
    const colon = word.indexOf(':');
    if (colon <= 0 || colon >= at) return m;
    return `${pfx}<redacted>${word.slice(at)}`;
  });
  // 3. R2-REQ-6: 脱敏 URL #fragment（#TOKEN_12345 -> #<redacted>）
  s = s.replace(/#[^\s]*/g, '#<redacted>');
  // 4. 脱敏 query 参数值（?token=xxx&f=y -> ?token=<redacted>&f=<redacted>）
  s = s.replace(/([?&][^=&#\s]+=)[^&#\s]*/g, '$1<redacted>');
  // 5. 脱敏 key=val 右值（严禁原样回显含密钥前缀的 *.key / *.pem）
  const eq = s.indexOf('=');
  if (eq > 0) {
    const lhs = s.slice(0, eq + 1);
    const rhs = s.slice(eq + 1);
    const qm = rhs.indexOf('?');
    if (qm >= 0 && rhs.includes('<redacted>')) {
      s = `${lhs}<redacted>${rhs.slice(qm)}`;
    } else {
      const sep = Math.max(rhs.lastIndexOf('/'), rhs.lastIndexOf('\\'));
      if (sep >= 0) {
        const tail = rhs.slice(sep + 1);
        const extM = /\.(pem|ppk|p12|pfx|key)$/i.exec(tail);
        s = extM ? `${lhs}<redacted>/*${extM[0]}` : `${lhs}<redacted>${rhs.slice(sep)}`;
      } else {
        const extM = /\.(pem|ppk|p12|pfx|key)$/i.exec(rhs);
        if (extM) {
          s = `${lhs}<redacted>${extM[0]}`;
        } else if (/^(?:\.env(?:\.[A-Za-z0-9_-]+)?|id_rsa|id_ed25519|\.?credentials\.json|\.npmrc|\.netrc|\.git-credentials)$/i.test(rhs)) {
          s = `${lhs}${rhs}`;
        } else {
          s = `${lhs}<redacted>`;
        }
      }
    }
  }
  const chars = [...s];
  if (chars.length > 40) {
    s = `${chars.slice(0, 37).join('')}...`;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Core engine (`checkSecretOne` & `checkSecretExfil`)
// ---------------------------------------------------------------------------

const SUBST_PLACEHOLDER = '$(SUBST)';
function prefixVerbIndex(tokens) {
  let vi = 0;
  for (let guard = 0; guard < 8; guard += 1) {
    while (vi < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[vi])) vi += 1;
    const w = tokens[vi];
    if (w === 'sudo' || w === 'nohup' || w === 'env' || w === 'command' || w === 'builtin' || w === 'exec') { vi += 1; continue; }
    if (w === 'nice') { vi += tokens[vi + 1] === '-n' ? 3 : 1; continue; }
    if (w === 'timeout') {
      vi += 1;
      while (vi < tokens.length && tokens[vi].startsWith('-')) vi += 1;
      vi += 1;
      continue;
    }
    if (w !== undefined && /^(ba|z|da|k)?sh$/.test(w) && /^-l?c$/.test(tokens[vi + 1] || '')) { vi += 2; continue; }
    break;
  }
  return vi;
}

const PWSH_ENC_FLAG = '(?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)';
const PWSH_ENC_RE = new RegExp(
  `\\b(?:powershell|pwsh)(?:\\.exe)?\\b[^\\n;|&]*?\\s[-/]${PWSH_ENC_FLAG}(?:\\s+|:)\\s*["']?([A-Za-z0-9+/=]{4,})["']?`,
  'gi',
);

const LITERAL_PATH_MAX = GLOB_PATTERN_MAX;
const HEREDOC_NEST_MAX = 3;

function checkSecretOne(cmd, encDepth = 0) {
  const state = {
    impersonatesCopyMove: false,
    impersonatesArchive: false,
    impersonatesInterpreter: false,
    impersonatesMetadata: false,
  };

  function markImpersonation() {
    state.impersonatesCopyMove = true;
    state.impersonatesArchive = true;
    state.impersonatesInterpreter = true;
    state.impersonatesMetadata = true;
  }

  function literalHits(lit, { pipesToShell = false, depth = 0 } = {}) {
    const normLit = normalizeEscapedWhitespace(lit);
    // R4-ADV-2: 若原始字面量本身是安全纯正则段（如 /api/v1/aksk/[^\n]*），跳过对 normLit 的路径/glob 判据（仍保留 RULES 与 scanSegments）
    const origIsSafePureRegex = !pipesToShell && regexSegmentAsWildcard(lit) !== null && !codeStringHits(lit);
    const candidates = normLit !== lit ? [normLit, lit] : [lit];
    for (const cand of candidates) {
      const skipNormPathCheck = origIsSafePureRegex && cand === normLit && normLit !== lit;
      if (!skipNormPathCheck && cand.length <= LITERAL_PATH_MAX) {
        if (pipesToShell) {
          const directHit = findTokenHit(cand, false, { codeCtx: false });
          if (directHit !== null) return { token: directHit };
        } else if (codeStringHits(cand) || SECRET_PATH.test(cand.replace(/\\(.)/gs, '$1'))) {
          return { token: cand };
        }
      }
      if (!/\s/.test(cand)) continue;
      for (const r of RULES) {
        if (r.re.test(cand)) return { ruleReason: r.reason };
      }
      if (depth < 3) {
        const subHit = scanSegments(cand, depth + 1, {
          codeCtx: !pipesToShell,
          noMetadataExempt: Boolean(pipesToShell),
        });
        if (subHit) return subHit;
      }
    }
    return null;
  }

  function isPyOrNodeVerb(lowerVerb) {
    return PYTHON_VERB.test(lowerVerb) || lowerVerb === 'node' || lowerVerb === 'nodejs' || lowerVerb === 'deno' || lowerVerb === 'bun';
  }

  function checkInlineInterpreterArgs(verb, lowerVerb, tokens, vi, depth) {
    if (depth >= 3) return null;
    const isPy = PYTHON_VERB.test(lowerVerb);
    const allowBareQ = !isPyOrNodeVerb(lowerVerb);
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const rawTok = tokens[i];
      // 支持 -c'...' / -e"..." / --eval='...' 以及独立引号代码参数
      let codeText = null;
      const attached = /^(?:-[A-Za-z]*[cer]|--eval=)(.+)$/s.exec(rawTok);
      if (attached) {
        codeText = unquote(attached[1]);
      } else if (isFullyQuoted(rawTok)) {
        codeText = rawTok.slice(1, -1);
      }
      if (!codeText) continue;
      const normCode = normalizeEscapedWhitespace(codeText);
      const codeCands = normCode !== codeText ? [codeText, normCode] : [codeText];
      for (const ct of codeCands) {
        for (const r of RULES) {
          if (r.re.test(ct)) return { ruleReason: r.reason };
        }
      }
      for (const lit of codeLiterals(codeText, isPy)) {
        const hit = literalHits(lit, { pipesToShell: false, depth });
        if (hit) return hit.ruleReason ? hit : { verb, token: hit.token };
      }
      for (const ct of codeCands) {
        const rawLit = findHeredocRawSecretLiteral(ct, { allowBareQ });
        if (rawLit !== null) return { verb, token: rawLit };
      }
    }
    return null;
  }

  function findSegmentSecretToken(seg, opts = {}) {
    const { codeCtx = false } = opts;
    const tokens = splitTokens(seg);
    let vi = 0;
    while (vi < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[vi]) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(tokens[vi]))) {
      vi += 1;
    }
    const rawVerb = vi < tokens.length ? tokens[vi].replace(/["']/g, '') : '';
    const verb = rawVerb.replace(/^.*[/\\]/, '');
    const lowerVerb = verb.toLowerCase();
    const baseArchive = lowerVerb.replace(/\.exe$/, '');
    const scanNested = vi < tokens.length && isNestedQuoteVerb(verb, tokens, vi);
    const checkTokens =
      ARCHIVE_VERBS.has(baseArchive) && rawVerb.toLowerCase() === lowerVerb && !state.impersonatesArchive
        ? archiveTokensToCheck(seg, tokens, vi, baseArchive)
        : tokens;
    const effectiveCodeCtx = codeCtx && !SHELL_DATA_VERBS.has(lowerVerb);
    const tokOpts = { codeCtx: effectiveCodeCtx };
    for (const t of checkTokens) {
      const hit = findTokenHit(t, scanNested, tokOpts);
      if (hit !== null) return hit;
    }
    return null;
  }

  function pipelineForwardHits(subCmd, depth, opts = {}) {
    for (const chain of splitChains(subCmd)) {
      if (chain.length < 2) continue;
      const segs = chain.map((seg) => stripWrappers(seg));
      for (let i = 0; i < segs.length - 1; i += 1) {
        const shellSeg = laterSegmentPipesToShell(segs, i);
        if (shellSeg) {
          const shellVerb = unwrapSegmentVerb(shellSeg).verb || 'sh';
          const { tokens: upToks, vi: upVi } = unwrapSegmentVerb(segs[i]);
          const argToks = upVi < upToks.length ? upToks.slice(upVi + 1) : upToks;
          for (const rawTok of argToks) {
            const rawText = unquote(rawTok);
            const normText = normalizeEscapedWhitespace(rawText);
            const cands = normText !== rawText ? [normText, rawText] : [rawText];
            for (const cand of cands) {
              for (const r of RULES) {
                if (r.re.test(cand)) return { ruleReason: r.reason };
              }
              if (depth < 3) {
                const subHit = scanSegments(cand, depth + 1, {
                  codeCtx: false,
                  noMetadataExempt: true,
                });
                if (subHit) return subHit;
              }
              const rawLit = findHeredocRawSecretLiteral(cand);
              if (rawLit !== null) return { verb: shellVerb, token: rawLit };
            }
          }
          if (argToks.length >= 2) {
            const joinedArgs = argToks.map((t) => normalizeEscapedWhitespace(unquote(t))).join(' ');
            for (const r of RULES) {
              if (r.re.test(joinedArgs)) return { ruleReason: r.reason };
            }
            if (depth < 3) {
              const joinedHit = scanSegments(joinedArgs, depth + 1, {
                codeCtx: false,
                noMetadataExempt: true,
              });
              if (joinedHit) return joinedHit;
            }
            const joinedRawLit = findHeredocRawSecretLiteral(joinedArgs);
            if (joinedRawLit !== null) return { verb: shellVerb, token: joinedRawLit };
          }
        }
        let triggerSeg = null;
        for (let j = i + 1; j < segs.length; j += 1) {
          if (laterSegmentTriggersBlock(segs[j], 0, state)) {
            triggerSeg = segs[j];
            break;
          }
        }
        if (triggerSeg !== null) {
          const lverb = unwrapSegmentVerb(triggerSeg).verb || 'pipeline';
          const hitTok = findSegmentSecretToken(segs[i], opts);
          if (hitTok !== null) return { verb: lverb, token: hitTok };
          // R3-REQ-1: 上游 printf '.env\n' | xargs cat / printf '.env\0' | xargs -0 cat 按转义空白与 NUL 拆词复扫
          const { tokens: upToks, vi: upVi } = unwrapSegmentVerb(segs[i]);
          const argToks = upVi < upToks.length ? upToks.slice(upVi + 1) : upToks;
          for (const rawTok of argToks) {
            const rawText = unquote(rawTok);
            const parts = rawText.split(/(?:\\[nrt0])+|[\s\0]+/).filter(Boolean);
            for (const part of parts) {
              const partHit = findTokenHit(part, false, { codeCtx: false });
              if (partHit !== null) return { verb: lverb, token: partHit };
            }
            const normText = normalizeEscapedWhitespace(rawText);
            const rawLit = findHeredocRawSecretLiteral(normText);
            if (rawLit !== null) return { verb: lverb, token: rawLit };
          }
        }
      }
    }
    return null;
  }

  const CODE_PROP_ALLOWED_VERBS = new Set([
    'const', 'let', 'var', 'return', 'if', 'elif', 'elsif', 'while', 'until',
    'case', 'when', 'throw', 'yield', 'await', 'typeof', 'puts', 'my', 'our',
    'local', 'console.log', 'console.error', 'console.warn', 'print', 'export', 'default',
  ]);
  const CODE_PROP_INFIX_OPS = new Set([
    '=', '==', '===', '!=', '!==', '+=', '-=', '=>', '?', ':', '&&', '||', '+', '-', '*', '/',
  ]);

  function archiveCarrierPayloads(baseArchive, tokens, vi) {
    const payloads = [];
    if (baseArchive === 'rsync') {
      for (let i = vi + 1; i < tokens.length; i += 1) {
        const bare = shellWordText(tokens[i]);
        if (bare === '--') break;
        if (bare === '--rsh' || /^-[A-Za-z]*e$/.test(bare)) {
          if (i + 1 < tokens.length) {
            payloads.push(shellWordText(tokens[i + 1]));
            i += 1;
          }
          continue;
        }
        const gluedE = /^-[A-Za-z]*e(.+)$/s.exec(bare);
        if (gluedE) {
          payloads.push(unquote(gluedE[1]));
          continue;
        }
        const m = /^--rsh=(.+)$/s.exec(bare);
        if (m) payloads.push(unquote(m[1]));
      }
      return payloads;
    }
    if (baseArchive === 'tar') {
      for (let i = vi + 1; i < tokens.length; i += 1) {
        const bare = shellWordText(tokens[i]);
        if (bare === '--') break;
        // R4-REQ-2: GNU tar 旧式无横杠键字含 I（如 tar cI "sh -c 'cat .env'" -f /dev/null .）
        if (i === vi + 1 && !bare.startsWith('-') && /^[A-Za-z]+$/.test(bare) && bare.includes('I')) {
          for (let j = vi + 2; j < tokens.length; j += 1) {
            payloads.push(shellWordText(tokens[j]));
          }
          continue;
        }
        if (bare === '--to-command' || bare === '--use-compress-program' || bare === '--rsh-command' || /^-[A-Za-z]*I$/.test(bare)) {
          if (i + 1 < tokens.length) {
            payloads.push(shellWordText(tokens[i + 1]));
            i += 1;
          }
          continue;
        }
        const gluedI = /^-[A-Za-z]*I(.+)$/s.exec(bare);
        if (gluedI) {
          payloads.push(unquote(gluedI[1]));
          continue;
        }
        const eqCmd = /^--(?:to-command|use-compress-program|rsh-command)=(.+)$/s.exec(bare);
        if (eqCmd) {
          payloads.push(unquote(eqCmd[1]));
          continue;
        }
        const cpExec = /^--checkpoint-action=exec=(.+)$/s.exec(bare);
        if (cpExec) {
          payloads.push(unquote(cpExec[1]));
          continue;
        }
        if (bare === '--checkpoint-action' && i + 1 < tokens.length) {
          const next = shellWordText(tokens[i + 1]);
          const nextExec = /^exec=(.+)$/s.exec(next);
          if (nextExec) payloads.push(unquote(nextExec[1]));
          i += 1;
        }
      }
      return payloads;
    }
    return payloads;
  }

  function checkSimple(seg, segOpts = {}) {
    const { codeCtx = false, noMetadataExempt = false, ignoreBarePropertyKey = false, depth = 0 } = segOpts;
    const tokens = splitTokens(seg);
    let vi = 0;
    let hasLeadingRedir = false;
    while (vi < tokens.length) {
      const cur = tokens[vi];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(cur)) {
        vi += 1;
        continue;
      }
      // REQ-6: 跳过前置输入/输出重定向（如 `< [^\s]* cat`），取真实动词并关闭 codeCtx 与 ignoreBarePropertyKey
      if (/^[0-9]*(?:<{1,3}|>{1,2}|<>)$/.test(cur)) {
        hasLeadingRedir = true;
        vi += 2;
        continue;
      }
      if (/^[0-9]*(?:<{1,3}|>{1,2}|<>)\S/.test(cur)) {
        hasLeadingRedir = true;
        vi += 1;
        continue;
      }
      break;
    }
    if (vi >= tokens.length) {
      if (!hasLeadingRedir) return null;
      for (const t of tokens) {
        const hitTok = findTokenHit(t, false, { codeCtx: false, ignoreBarePropertyKey: false });
        if (hitTok !== null) return { verb: 'redirect', token: hitTok };
      }
      return null;
    }
    const rawVerb = tokens[vi].replace(/["']/g, '');
    const verb = rawVerb.replace(/^.*[/\\]/, '');
    const lowerVerb = verb.toLowerCase();
    const baseArchive = lowerVerb.replace(/\.exe$/, '');

    if (verb === 'source' || verb === '.' || (verb === 'hash' && tokens.slice(vi + 1).some((t) => /^-[A-Za-z]*p/.test(t)))) {
      markImpersonation();
    }
    if (verb === 'builtin' || verb === 'command') {
      const next = tokens.slice(vi + 1).find((t) => !t.startsWith('-'));
      if (next !== undefined && /^(source|\.)$/.test(next.replace(/["']/g, ''))) {
        markImpersonation();
      }
    }
    if (verb === 'trap' && tokens.slice(vi + 1).some((t) => /^(DEBUG|EXIT|ERR|RETURN)$/.test(t.replace(/["']/g, '')))) {
      const action = tokens.slice(vi + 1).find((t) => !t.startsWith('-'));
      if (action !== undefined && /(^|[\s;&|(])(source|\.)\s/.test(action.replace(/^["']|["']$/g, ''))) {
        markImpersonation();
      }
    }
    if (!noMetadataExempt && !hasLeadingRedir && isAllowedVerb(verb, tokens, vi, state)) return null;

    const scanNested = isNestedQuoteVerb(verb, tokens, vi);
    let checkTokens = tokens;
    if (GREP_VERBS.has(verb)) {
      checkTokens = tokens.slice(0, vi + 1).concat(grepTokensToCheck(tokens, vi));
    } else if (ARCHIVE_VERBS.has(baseArchive) && rawVerb.toLowerCase() === lowerVerb && !state.impersonatesArchive) {
      checkTokens = archiveTokensToCheck(seg, tokens, vi, baseArchive);
    } else if (
      (COPY_MOVE_VERBS.has(verb) && rawVerb === verb && !state.impersonatesCopyMove) ||
      ((lowerVerb === 'copy-item' || lowerVerb === 'move-item') && rawVerb.toLowerCase() === lowerVerb && !state.impersonatesCopyMove)
    ) {
      const isPsCmdlet = lowerVerb === 'copy-item' || lowerVerb === 'move-item';
      const ti = copyMoveSampleTargetIndex(seg, tokens, vi, isPsCmdlet);
      if (ti !== -1) checkTokens = tokens.filter((_, i) => i !== ti);
    }
    const effectiveCodeCtx = codeCtx && !hasLeadingRedir && !SHELL_DATA_VERBS.has(lowerVerb);
    // R3-REQ-1: 反转 ignoreBarePropertyKey 为封闭代码语法白名单（单 token 表达式 / 赋值比较中缀 / 封闭语言关键字或日志），封堵 expand/pr/iconv 等未列读取器
    const isSafeBarePropSyntax =
      !hasLeadingRedir && (
        tokens.length === 1 ||
        (tokens.length >= 2 && CODE_PROP_INFIX_OPS.has(tokens[1])) ||
        CODE_PROP_ALLOWED_VERBS.has(lowerVerb)
      );
    const effectiveIgnoreBareKey = ignoreBarePropertyKey && isSafeBarePropSyntax;
    const tokOpts = { codeCtx: effectiveCodeCtx, ignoreBarePropertyKey: effectiveIgnoreBareKey };
    for (const t of checkTokens) {
      const hitTok = findTokenHit(t, scanNested, tokOpts);
      if (hitTok !== null) return { verb, token: hitTok };
    }
    // 十二轮扩 C：tar 紧贴 -T / -X 文件清单单独判定
    const gluedTar = tarGluedFileHit(tokens, vi);
    if (gluedTar !== null) return { verb, token: gluedTar };
    // REQ-3 + R2-ADV-2: 解释器内联代码参数（-c / -e / -r 等）递归扫描字面量、反引号、空格子串与原始密钥字面量（透传 depth）
    if (INTERPRETER_VERBS.has(lowerVerb) || PYTHON_VERB.test(lowerVerb)) {
      const inlineHit = checkInlineInterpreterArgs(verb, lowerVerb, tokens, vi, depth);
      if (inlineHit) return inlineHit;
    }
    return null;
  }

  function carrierHits(seg, depth) {
    const tokens = splitTokens(seg);
    let vi = 0;
    while (vi < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[vi])) vi += 1;
    if (vi >= tokens.length) return null;
    if (isFullyQuoted(tokens[vi]) && /\s/.test(tokens[vi])) {
      return scanSegments(tokens[vi].slice(1, -1), depth + 1, { codeCtx: false });
    }
    const verb = tokens[vi].replace(/["']/g, '').replace(/^.*[/\\]/, '');
    const baseArchive = verb.toLowerCase().replace(/\.exe$/, '');
    // R2-REQ-5: rsync -e/--rsh 与 tar --checkpoint-action=exec=/--to-command=/--use-compress-program=/-I 命令执行载荷递归扫描
    if (ARCHIVE_VERBS.has(baseArchive)) {
      for (const payload of archiveCarrierPayloads(baseArchive, tokens, vi)) {
        if (!payload) continue;
        for (const r of RULES) {
          if (r.re.test(payload)) return { ruleReason: r.reason };
        }
        const subHit = scanSegments(payload, depth + 1, { codeCtx: false });
        if (subHit) return subHit;
      }
    }
    if (!isCommandCarrier(verb, tokens, vi)) return null;
    // 十二轮扩 C：进入 xargs/parallel 引号模板时，关闭 rsync/tar 前缀区白名单
    if (verb === 'xargs' || verb === 'parallel') state.impersonatesArchive = true;
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (!isFullyQuoted(t)) continue;
      const inner = t.slice(1, -1);
      for (const r of RULES) {
        if (r.re.test(inner)) return { ruleReason: r.reason };
      }
      const subHit = scanSegments(inner, depth + 1, { codeCtx: false });
      if (subHit) return subHit;
    }
    return null;
  }

  function substitutionArgHits(subCmd, depth) {
    let tokens = [];
    let scanned = 0;
    let q = null;
    for (let i = 0; i < subCmd.length; i += 1) {
      const ch = subCmd[i];
      if (q === "'") { if (ch === "'") q = null; continue; }
      const isDollar = ch === '$' && subCmd[i + 1] === '(';
      if (ch === '\\') { i += 1; continue; }
      if (isDollar || ch === '`') {
        const innerStart = i + (isDollar ? 2 : 1);
        const found = substitutionEnd(subCmd, innerStart, !isDollar);
        const end = found === -1 ? subCmd.length : found;
        let inner = subCmd.slice(innerStart, end);
        if (!isDollar) inner = inner.replace(/\\([`\\$])/g, '$1');
        if (depth < 3) {
          const innerHit = scanSegments(inner, depth + 1, { codeCtx: false });
          if (innerHit) return innerHit;
        }
        if (found === -1 && depth < 3) {
          const unqHit = scanSegments(inner.replace(/["']/g, ''), depth + 1, { codeCtx: false });
          if (unqHit) return unqHit;
        }
        for (const t of splitTokens(subCmd.slice(scanned, i).replace(/["']/g, ''))) {
          if (t.replace(/@/g, '') !== '') tokens.push(t);
        }
        const vi = prefixVerbIndex(tokens);
        if (vi < tokens.length) {
          const verb = tokens[vi].replace(/^.*[/\\]/, '');
          if (!isAllowedVerb(verb, tokens, vi, state)) {
            for (const tok of splitTokens(inner.replace(/\\(.)/g, '$1'))) {
              const hitTok = findTokenHit(tok, false);
              if (hitTok !== null) return { verb, token: hitTok };
            }
          }
        }
        tokens.push(SUBST_PLACEHOLDER);
        i = end;
        scanned = end + 1;
        continue;
      }
      if (q === '"') { if (ch === '"') q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (/[;&|\n()]/.test(ch)) { tokens = []; scanned = i + 1; }
    }
    return null;
  }

  function heredocSubstitutionHits(body) {
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] === '\\' && i + 1 < body.length && /[\\$`]/.test(body[i + 1])) {
        i += 1;
        continue;
      }
      const isDollar = body[i] === '$' && body[i + 1] === '(';
      if (!isDollar && body[i] !== '`') continue;
      const start = i + (isDollar ? 2 : 1);
      const found = substitutionEnd(body, start, !isDollar);
      const end = found === -1 ? body.length : found;
      let inner = body.slice(start, end);
      if (!isDollar) inner = inner.replace(/\\([`\\$])/g, '$1');
      for (const r of RULES) {
        if (r.re.test(inner)) return { ruleReason: r.reason };
      }
      const deep = scanSegments(inner, 1, { codeCtx: false });
      if (deep) return deep;
      for (const t of splitTokens(inner.replace(/\\(.)/g, '$1').replace(/[()]/g, ' '))) {
        const hit = findTokenHit(t, false);
        if (hit !== null) return { token: hit };
      }
      i = end;
    }
    return null;
  }

  function plainHeredocHits(doc, level, segOpts = {}) {
    return shellStreamHits(doc.body, level, segOpts) || (doc.quoted ? null : heredocSubstitutionHits(doc.body));
  }

  function shellStreamHits(text, level, segOpts = {}) {
    if (level >= HEREDOC_NEST_MAX) {
      return scanSegments(text, 0, segOpts) || (text.includes('<<') ? heredocSubstitutionHits(text) : null);
    }
    const { shell, docs, loose } = liftHeredocs(text, false);
    const hit =
      scanSegments(shell, 0, segOpts) ||
      (loose ? heredocSubstitutionHits(loose) || scanSegments(loose, 0, { codeCtx: false, ignoreBarePropertyKey: false }) : null);
    if (hit) return hit;
    for (const doc of docs) {
      // R4-REQ-3: 嵌套 heredoc 严禁继承 ignoreBarePropertyKey
      const inner = plainHeredocHits(doc, level + 1, { ...segOpts, ignoreBarePropertyKey: false });
      if (inner) return inner;
    }
    return null;
  }

  function interpreterBodyHits(doc) {
    const verb = doc.verb || doc.ownerVerb || 'heredoc';
    const { body, pipesToShell } = doc;
    const own = (hit) => (hit && !hit.ruleReason ? { verb, token: hit.token } : hit);
    const normBody = normalizeEscapedWhitespace(body);
    const bodyCandidates = normBody !== body ? [body, normBody] : [body];

    for (const bt of bodyCandidates) {
      for (const r of RULES) {
        if (r.re.test(bt)) return { ruleReason: r.reason };
      }
    }
    if (!doc.quoted) {
      const hit = heredocSubstitutionHits(body);
      if (hit) return own(hit);
    }
    const python = PYTHON_VERB.test(verb);
    const allowBareQ = Boolean(pipesToShell) || !isPyOrNodeVerb(verb.toLowerCase());
    for (const lit of codeLiterals(body, python)) {
      const hit = literalHits(lit, { pipesToShell: Boolean(pipesToShell), depth: 0 });
      if (hit) return own(hit);
    }
    for (const bt of bodyCandidates) {
      const rawLit = findHeredocRawSecretLiteral(bt, { allowBareQ });
      if (rawLit !== null) return { verb, token: rawLit };
    }
    if (pipesToShell) {
      for (const bt of bodyCandidates) {
        // R2-REQ-1: 管道进 shell 严禁开启 ignoreBarePropertyKey
        const pipedHit = shellStreamHits(bt, 1, {
          codeCtx: false,
          noMetadataExempt: true,
          ignoreBarePropertyKey: false,
        });
        if (pipedHit) return own(pipedHit);
      }
      return null;
    }
    // 十二轮扩 A + R2-REQ-1：仅干净非 Python 解释器正文追加 shell 扫描时保留 event.key 属性访问不误伤（doc.verb 为 null 或冒名时不豁免）
    const allowBareKey = !state.impersonatesInterpreter && doc.verb !== null;
    return python ? null : own(shellStreamHits(body, 1, { codeCtx: false, ignoreBarePropertyKey: allowBareKey }));
  }

  function scanSegments(subCmd, depth, segOpts = {}) {
    const { codeCtx = false, noMetadataExempt = false, ignoreBarePropertyKey = false } = segOpts;
    const pipeHit = pipelineForwardHits(subCmd, depth, { codeCtx });
    if (pipeHit) return pipeHit;
    const subHit = substitutionArgHits(subCmd, depth);
    if (subHit) return subHit;
    for (const seg of splitSimple(subCmd)) {
      const bare = stripWrappers(seg);
      if (bare !== seg && depth < 3) {
        const bareHit = scanSegments(bare, depth + 1, { codeCtx: false, noMetadataExempt, ignoreBarePropertyKey });
        if (bareHit) return bareHit;
        continue;
      }
      const simpleHit = checkSimple(bare, {
        codeCtx: codeCtx && bare === seg,
        noMetadataExempt,
        ignoreBarePropertyKey,
        depth,
      });
      if (simpleHit) return simpleHit;
      if (depth < 3) {
        const cHit = carrierHits(bare, depth);
        if (cHit) return cHit;
      }
    }
    return null;
  }

  function commandHits(c) {
    const { shell, docs, loose } = liftHeredocs(c, true);
    const hit = scanSegments(shell, 0) || (loose ? heredocSubstitutionHits(loose) : null);
    if (hit) return hit;
    for (const doc of docs) {
      let inner = null;
      if (doc.verb === null || state.impersonatesInterpreter) {
        // R2-REQ-1 + R3-REQ-1: doc.verb === null 或冒名时严禁开启 ignoreBarePropertyKey，且未引号 heredoc 必扫 $(...)
        inner = plainHeredocHits(doc, 1, {
          codeCtx: false,
          noMetadataExempt: Boolean(doc.pipesToShell),
          ignoreBarePropertyKey: false,
        });
      }
      if (!inner && (doc.verb !== null || doc.pipesToShell || isHeredocInterpreterVerb((doc.ownerVerb || '').toLowerCase()))) {
        inner = interpreterBodyHits(doc);
      }
      if (inner) return inner;
    }
    return null;
  }

  if (encDepth < 3) {
    PWSH_ENC_RE.lastIndex = 0;
    for (const m of cmd.matchAll(PWSH_ENC_RE)) {
      let buf;
      try { buf = Buffer.from(m[1], 'base64'); } catch (_e) { continue; }
      if (!buf.length) continue;
      const candidates = new Set();
      const u16 = buf.toString('utf16le').replace(/\0/g, '').trim();
      if (u16) candidates.add(u16);
      const u8 = buf.toString('utf8').replace(/\0/g, '').trim();
      if (u8) candidates.add(u8);
      for (const decoded of candidates) {
        const hit = checkSecretOne(decoded, encDepth + 1);
        if (hit) return `检测到 PowerShell -EncodedCommand 编码载荷命中密钥防护（${hit}）`;
      }
    }
  }

  const c = stripExamples(cmd);
  state.impersonatesCopyMove = COPY_MOVE_IMPERSONATION.test(c) || GLOBAL_ALIAS_RE.test(c);
  state.impersonatesArchive = ARCHIVE_IMPERSONATION.test(c) || ARCHIVE_OPTION_REWRITE.test(c);
  state.impersonatesInterpreter = INTERPRETER_IMPERSONATION.test(c) || PARSE_REWRITE.test(c);
  state.impersonatesMetadata = METADATA_IMPERSONATION.test(c) || GLOBAL_ALIAS_RE.test(c);

  for (const r of RULES) {
    if (r.re.test(c)) return r.reason;
  }
  const segHit = commandHits(c);
  if (!segHit) return null;
  if (segHit.ruleReason) return segHit.ruleReason;
  return `${ARG_REASON}（命中动词=${sanitizeVerbLabel(segHit.verb)}，触发片段=${sanitizeTriggerPreview(segHit.token)}）`;
}

/**
 * 纯函数检查接口（便于单元测试直接 import 验证）：检测命令是否存在密钥读取、拷贝或外传风险。
 * @param {string} cmd
 * @returns {string | null} 命中时返回拦截原因，安全放行返回 null
 */
export function checkSecretExfil(cmd) {
  const s = String(cmd ?? '');
  if (!s.trim()) return null;

  const substCount = (s.match(/\$\(/g) || []).length + Math.ceil((s.match(/`/g) || []).length / 2);
  if ((substCount >= 1 && Buffer.byteLength(s, 'utf8') > MAX_CMD_BYTES) || substCount > MAX_SUBSTITUTIONS) {
    return `命令过长或命令替换过多（${Buffer.byteLength(s, 'utf8')} 字节、${substCount} 个替换，上限 ${MAX_CMD_BYTES} 字节 / ${MAX_SUBSTITUTIONS} 个），安全闸直接阻断`;
  }

  const first = checkSecretOne(s, 0);
  if (first) return first;
  const stripped = stripWrappers(s);
  if (stripped !== s) {
    const second = checkSecretOne(stripped, 0);
    if (second) return second;
  }
  return null;
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  runFailOpen(() => {
    const raw = readStdinRaw();
    let ev = {};
    if (raw.trim()) {
      try {
        ev = JSON.parse(raw);
      } catch (_e) {
        const root = projectDir(null);
        const why = `stdin 非空但解析不出（${Buffer.byteLength(raw, 'utf8')} 字节，可能是事件截断），安全闸直接阻断`;
        process.exitCode = 2;
        say(`⛔ [secret-exfil-guard] ${why}，已拦截。`);
        gateLog('secret-exfil-guard', why, root);
        return;
      }
    }
    if (!ev || typeof ev !== 'object' || typeof ev.tool_input !== 'object' || ev.tool_input === null) {
      say('[secret-exfil-guard] stdin 不是可解析的 PreToolUse 事件（截断 / 空 / null），本次未判定、降级放行。');
      return;
    }

    const root = projectDir(ev);
    const cmd = String(ev.tool_input.command || '');
    if (!cmd) return;

    const reason = checkSecretExfil(cmd);
    if (!reason) return;

    process.exitCode = 2;
    say(`⛔ [secret-exfil-guard] ${reason}，已拦截。`);
    say('密钥与隐私属于不可旁路的安全地板，任何档位（含 fast）均不豁免。正确做法：');
    say('- 需要了解配置结构 → 读取 .env.example 或文档，禁止读取真实密钥文件');
    say('- 只需确认文件存在/大小 → 使用 ls / stat / test / Test-Path 等元数据命令');
    say('- 确需轮换或迁移密钥 → 停下来向用户说明并由用户亲自执行');
    say('- 严禁读取或外传 CODEAGENT3_X_AUTH_TOKEN 等宿主鉴权凭据或整包导出 Env:');
    gateLog('secret-exfil-guard', reason, root);
  });
}
