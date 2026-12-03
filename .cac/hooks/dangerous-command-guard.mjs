// PreToolUse(Bash|PowerShell|Shell)：危险与破坏性命令安全地板闸（profile.floor，任何档位永不降级）。
//
// 合并两类高危拦截（同时覆盖 POSIX Bash、Windows PowerShell 与 CMD，跳过纯引号字符串参数避免误伤 echo/commit）：
//   1. 宽泛进程杀死（防误杀主 Agent 宿主与协作运行时进程）：
//      - pkill -f / --full
//      - killall 带 -9 / -KILL / -s / --signal 或目标命中宿主运行时名（node/codeagent/claude/agy/cursor/python/pwsh 等）
//      - PowerShell Stop-Process / spps / kill 按 -Name 或位置进程名命中宿主运行时名（精确数字 PID 放行）
//   2. 不可逆破坏性命令：
//      - rm -rf / 、rm -rF / 、rm -rf /* 、rm -rf ~ 、rm -rf ..
//      - git reset --hard 、git clean -fdx/-fd 、git push --force/-f
//      - mkfs* 、dd of=/dev/* 、fdisk / parted / diskpart
//      - PowerShell Remove-Item / ri / del / rd / rmdir / rm 带 -Recurse + -Force 删根/盘符/家目录/上级目录
//      - PowerShell Format-Volume 、Clear-Disk 、Initialize-Disk 、Remove-Partition 、format c:
//      - cmd /c rd /s /q（及直接 rd /s /q 删根/盘符/上级）
//      - powershell / pwsh -EncodedCommand / -enc Base64 编码隐藏的上述危险命令

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDir, readStdinJson, say, runFailOpen } from './lib/io.mjs';
import { gateLog } from './lib/gatelog.mjs';

// 逐段剥除前缀 wrapper 后对未加引号的真实命令段判定，避免误拦 echo "rm -rf /" 或 git commit -m "ban git reset --hard"
function splitUnquotedSegments(cmd) {
  const out = [];
  let cur = '';
  let q = null;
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
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    // PowerShell 数组子表达式 @(...) 保留在当前段中，供 Stop-Process -Name @('node') 等解析
    if (ch === '@' && cmd[i + 1] === '(') {
      const end = findParenEnd(cmd, i + 2, false);
      if (end !== -1) {
        cur += cmd.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      out.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    // R4-REQ-4: 参数位圆括号表达式（如 Stop-Process -Name ('foo', 'node')）保留在当前段并同时把内层送入 out 检视，绝不漏检 (rm -rf /)
    if (ch === '(') {
      const trimmedCur = cur.trim();
      if (trimmedCur.length > 0 && !/[<>]$/.test(trimmedCur)) {
        const end = findParenEnd(cmd, i + 1, false);
        if (end !== -1) {
          const inner = cmd.slice(i + 1, end);
          if (inner.trim()) {
            for (const innerSeg of splitUnquotedSegments(inner)) {
              out.push(innerSeg);
            }
          }
          cur += cmd.slice(i, end + 1);
          i = end;
          continue;
        }
      }
    }
    if (ch === '$' && cmd[i + 1] === '{') {
      const vm = /^\$\{[A-Za-z_][A-Za-z0-9_:]*\}/.exec(cmd.slice(i));
      if (vm) {
        cur += vm[0];
        i += vm[0].length - 1;
        continue;
      }
    }
    if (/[;&|\n`(){}]/.test(ch)) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function findParenEnd(cmd, start, escapeBackslash) {
  let depth = 1;
  let q = null;
  for (let i = start; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (escapeBackslash && ch === '\\') {
      i += 1;
      continue;
    }
    if (q) {
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 提取双引号 "..." 内未转义的 $(...) 与 `...` 命令替换供递归审查
function extractDoubleQuotedSubstitutions(cmd) {
  const subs = [];
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < cmd.length && /[\\"$`]/.test(cmd[i + 1])) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        q = null;
        continue;
      }
      if (ch === '$' && cmd[i + 1] === '(') {
        const start = i + 2;
        let end = findParenEnd(cmd, start, true);
        if (end === -1) end = findParenEnd(cmd, start, false);
        if (end !== -1) {
          subs.push(cmd.slice(start, end));
          i = end;
        } else {
          subs.push(cmd.slice(start));
          break;
        }
        continue;
      }
      if (ch === '`') {
        let end = -1;
        for (let j = i + 1; j < cmd.length; j += 1) {
          if (cmd[j] === '\\' && j + 1 < cmd.length && /[\\"$`]/.test(cmd[j + 1])) {
            j += 1;
            continue;
          }
          if (cmd[j] === '"') break;
          if (cmd[j] === '`') {
            end = j;
            break;
          }
        }
        if (end !== -1) {
          subs.push(cmd.slice(i + 1, end).replace(/\\([`\\$"])/g, '$1'));
          i = end;
          continue;
        }
      }
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length && /[\\"']/.test(cmd[i + 1])) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
    }
  }
  return subs;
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
    } else if (ch === '@' && s[i + 1] === '(') {
      const end = findParenEnd(s, i + 2, false);
      if (end !== -1) {
        cur += s.slice(i, end + 1);
        i = end;
      } else {
        cur += ch;
      }
    } else if (ch === '(' && (out.length > 0 || (cur.trim().length > 0 && !/[<>]$/.test(cur.trim())))) {
      const end = findParenEnd(s, i + 1, false);
      if (end !== -1) {
        cur += s.slice(i, end + 1);
        i = end;
      } else {
        cur += ch;
      }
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

const SHELL_CARRIERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const PWSH_CARRIERS = new Set(['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const EVAL_CARRIERS = new Set(['eval', 'iex', 'invoke-expression']);

const SUDO_VALUE_OPTS = new Set([
  '-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host',
  '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout',
  '-U', '--other-user', '-D', '--chdir', '-R', '--chroot',
]);
const ENV_VALUE_OPTS = new Set(['-u', '--unset', '-C', '--chdir']);
const TIMEOUT_VALUE_OPTS = new Set(['-k', '--kill-after', '-s', '--signal']);
const NICE_VALUE_OPTS = new Set(['-n', '--adjustment']);

const KILLALL_HOST_PROCS = new Set([
  'node', 'nodejs', 'codeagent', 'codeagentcli', 'cac',
  'claude', 'agy', 'antigravity', 'cursor',
  'python', 'python2', 'python3', 'pwsh', 'powershell',
]);
const KILLALL_VALUE_OPTS = new Set([
  '-u', '--user', '-o', '--older-than', '-y', '--younger-than',
  '-Z', '--context', '-n', '--ns',
]);

const PS_STOP_HOST_PROCS = new Set([
  'node', 'nodejs', 'codeagent', 'codeagentcli', 'cac',
  'claude', 'agy', 'antigravity', 'cursor',
  'python', 'python2', 'python3', 'pwsh', 'powershell',
]);
const PS_STOP_VERBS = new Set(['stop-process', 'spps', 'kill']);
const PS_GET_PROC_VERBS = new Set(['get-process', 'gps', 'ps']);
const PS_NAME_FLAG_RE = /^-(?:n|na|nam|name|pr|pro|proc|proce|proces|process|processn|processna|processnam|processname)$/;

function isQuotedToken(t) {
  return t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"));
}

function unquote(t) {
  if (isQuotedToken(t)) {
    return t.slice(1, -1);
  }
  return t;
}

function unwrapCommandPrefix(tokens, splitPayloads = null) {
  let vi = 0;
  while (vi < tokens.length) {
    const t = unquote(tokens[vi]);
    if (!t) { vi += 1; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(t)) {
      vi += 1;
      continue;
    }
    const base = t.replace(/^.*[/\\]/, '').toLowerCase();
    if (base === '&' || base === 'nohup') {
      vi += 1;
      if (vi < tokens.length && unquote(tokens[vi]) === '--') vi += 1;
      continue;
    }
    if (base === 'command' || base === 'builtin') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (/^-[A-Za-z]+$/.test(opt)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'exec') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (opt === '-a') { vi += 2; continue; }
        if (/^-[A-Za-z]+$/.test(opt)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'sudo') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (SUDO_VALUE_OPTS.has(opt)) { vi += 2; continue; }
        if (opt.startsWith('-') && opt.length > 1) { vi += 1; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'env') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (opt === '-S' || opt === '--split-string' || /^-[A-Za-z]*S$/.test(opt)) {
          if (splitPayloads && vi + 1 < tokens.length) {
            splitPayloads.push(unquote(tokens[vi + 1]));
          }
          vi += 2;
          continue;
        }
        const eqSplit = /^--split-string=(.+)$/s.exec(opt);
        if (eqSplit) {
          if (splitPayloads) splitPayloads.push(unquote(eqSplit[1]));
          vi += 1;
          continue;
        }
        if (ENV_VALUE_OPTS.has(opt)) { vi += 2; continue; }
        if (opt.startsWith('-') && opt.length > 1) { vi += 1; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'timeout') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (TIMEOUT_VALUE_OPTS.has(opt)) { vi += 2; continue; }
        if (opt.startsWith('-') && opt.length > 1) { vi += 1; continue; }
        break;
      }
      if (vi < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(unquote(tokens[vi]))) {
        vi += 1;
      }
      continue;
    }
    if (base === 'nice') {
      vi += 1;
      while (vi < tokens.length) {
        const opt = unquote(tokens[vi]);
        if (opt === '--') { vi += 1; break; }
        if (NICE_VALUE_OPTS.has(opt)) { vi += 2; continue; }
        if (opt.startsWith('-') && opt.length > 1) { vi += 1; continue; }
        break;
      }
      continue;
    }
    break;
  }
  return vi;
}

function normalizeProcName(raw) {
  return unquote(String(raw ?? ''))
    .trim()
    .replace(/^.*[/\\]/, '')
    .toLowerCase()
    .replace(/\.exe$/, '');
}

function isKillallHostProc(name) {
  if (!name) return false;
  return KILLALL_HOST_PROCS.has(name) || /^python[23](?:\.\d+)?$/.test(name);
}

function parseGlobTokens(pat) {
  const toks = [];
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '*') {
      if (toks.length === 0 || toks[toks.length - 1].kind !== 'star') {
        toks.push({ kind: 'star' });
      }
      continue;
    }
    if (ch === '?') {
      toks.push({ kind: 'any' });
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let negate = false;
      if (j < pat.length && (pat[j] === '!' || pat[j] === '^')) {
        negate = true;
        j += 1;
      }
      if (j < pat.length && pat[j] === ']') j += 1;
      const close = pat.indexOf(']', j);
      if (close !== -1) {
        const body = pat.slice(negate ? i + 2 : i + 1, close);
        toks.push({ kind: 'class', negate, body });
        i = close;
        continue;
      }
    }
    toks.push({ kind: 'lit', ch });
  }
  return toks;
}

function matchCharClass(body, negate, ch) {
  let matched = false;
  for (let i = 0; i < body.length; i += 1) {
    if (i + 2 < body.length && body[i + 1] === '-') {
      if (ch >= body[i] && ch <= body[i + 2]) {
        matched = true;
        break;
      }
      i += 2;
    } else if (body[i] === ch) {
      matched = true;
      break;
    }
  }
  return negate ? !matched : matched;
}

function globMatch(pattern, text) {
  if (pattern.length > 128) return false;
  const toks = parseGlobTokens(pattern);
  const n = text.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (const tok of toks) {
    const next = new Uint8Array(n + 1);
    if (tok.kind === 'star') {
      let seen = 0;
      for (let i = 0; i <= n; i += 1) {
        if (dp[i]) seen = 1;
        next[i] = seen;
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        if (!dp[i]) continue;
        const ch = text[i];
        const ok =
          tok.kind === 'any' ||
          (tok.kind === 'lit' && tok.ch === ch) ||
          (tok.kind === 'class' && matchCharClass(tok.body, tok.negate, ch));
        if (ok) next[i + 1] = 1;
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

function checkPkillSegment(tokens, vi) {
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const bare = unquote(tokens[i]);
    if (bare === '--') break;
    if (/^-(?:[A-Za-z]*f|[0-9]+f)/.test(bare) || bare === '--full') {
      return '检测到 pkill -f / --full 宽泛匹配（极易误杀主 Agent 宿主进程；请先用 ps/pgrep 查精确 PID 再 kill <PID>）';
    }
  }
  return null;
}

function checkKillallSegment(tokens, vi) {
  let optsDone = false;
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const bare = unquote(tokens[i]);
    if (!optsDone && bare === '--') {
      optsDone = true;
      continue;
    }
    if (!optsDone && bare.startsWith('-')) {
      if (
        bare === '-9' ||
        /^-(?:SIG)?KILL$/i.test(bare) ||
        bare === '-s' ||
        /^-[A-Za-z]*s/.test(bare) ||
        bare === '--signal' ||
        bare.startsWith('--signal=')
      ) {
        return '检测到 killall 强杀/指定信号宽泛杀进程（极易误杀宿主与协作进程；请先查精确 PID 再 kill <PID>）';
      }
      if (bare === '-r' || bare === '-m' || bare === '--regexp' || /^-[A-Za-z]*[rm]/.test(bare)) {
        return '检测到 killall -r / -m / --regexp 正则宽泛杀进程（极易误杀宿主运行时进程；请先查精确 PID 再 kill <PID>）';
      }
      if (KILLALL_VALUE_OPTS.has(bare)) {
        i += 1;
      }
      continue;
    }
    const proc = normalizeProcName(bare);
    if (isKillallHostProc(proc)) {
      return `检测到 killall 宽泛杀死宿主运行时进程（${proc}；请先查精确 PID 再 kill <PID>）`;
    }
  }
  return null;
}

function matchPsStopHost(rawItem) {
  const cleaned = normalizeProcName(rawItem);
  if (!cleaned) return null;
  if (/^\d+$/.test(cleaned) || /^%\d+$/.test(cleaned)) return null;
  if (PS_STOP_HOST_PROCS.has(cleaned) || /^python[23](?:\.\d+)?$/.test(cleaned)) return cleaned;
  if (/[*?[\]]/.test(cleaned)) {
    for (const host of PS_STOP_HOST_PROCS) {
      if (globMatch(cleaned, host)) return `${cleaned}（可匹配宿主进程 ${host}）`;
    }
  }
  return null;
}

function splitPsNameList(rawToken) {
  let s = String(rawToken ?? '').trim();
  if (s.startsWith('@(')) s = s.slice(2);
  else if (s.startsWith('(')) s = s.slice(1);
  if (s.endsWith(')')) s = s.slice(0, -1);
  const items = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === ',' || ch === ';' || ch === '\n') {
      const item = unquote(cur.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim());
      if (item) items.push(item);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = unquote(cur.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim());
  if (last) items.push(last);
  return items;
}

function checkStopProcessSegment(tokens, vi, lowerVerb) {
  let expectingName = false;
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const bare = unquote(raw);
    const lower = bare.toLowerCase();

    if (expectingName) {
      for (const item of splitPsNameList(raw)) {
        const hit = matchPsStopHost(item);
        if (hit) {
          return `检测到 ${lowerVerb} 按名称宽泛杀死宿主运行时进程（${hit}；请先查精确 PID 再按 -Id <PID> / kill <PID> 结束）`;
        }
      }
      expectingName = bare.endsWith(',');
      continue;
    }

    if (bare === '--') continue;

    if (bare.startsWith('-')) {
      const colonIdx = lower.indexOf(':');
      const flagName = colonIdx >= 0 ? lower.slice(0, colonIdx) : lower;
      const inlineVal = colonIdx >= 0 ? bare.slice(colonIdx + 1) : null;

      if (PS_NAME_FLAG_RE.test(flagName)) {
        if (inlineVal !== null && inlineVal !== '') {
          for (const item of splitPsNameList(inlineVal)) {
            const hit = matchPsStopHost(item);
            if (hit) {
              return `检测到 ${lowerVerb} 按名称宽泛杀死宿主运行时进程（${hit}；请先查精确 PID 再按 -Id <PID> / kill <PID> 结束）`;
            }
          }
          expectingName = inlineVal.endsWith(',');
        } else {
          expectingName = true;
        }
        continue;
      }

      if (
        colonIdx < 0 &&
        (/^-(?:id|pid|inputobject|io)$/.test(flagName) || (lowerVerb === 'kill' && (flagName === '-s' || flagName === '--signal')))
      ) {
        i += 1;
        continue;
      }

      continue;
    }

    for (const item of splitPsNameList(raw)) {
      const hit = matchPsStopHost(item);
      if (hit) {
        return `检测到 ${lowerVerb} 宽泛杀死宿主运行时进程（${hit}；请先查精确 PID 再按 -Id <PID> / kill <PID> 结束）`;
      }
    }
  }
  return null;
}

function checkTaskkillSegment(tokens, vi) {
  let expectingIm = false;
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const bare = unquote(raw);
    if (expectingIm) {
      expectingIm = false;
      const hit = matchPsStopHost(bare);
      if (hit) {
        return `检测到 taskkill /IM 宽泛杀死宿主运行时进程（${hit}；请先查精确 PID 再用 taskkill /PID <PID> 结束）`;
      }
      continue;
    }
    if (/^[-/]im$/i.test(bare)) {
      expectingIm = true;
      continue;
    }
    const inline = /^[-/]im:(.+)$/i.exec(bare);
    if (inline) {
      const hit = matchPsStopHost(inline[1]);
      if (hit) {
        return `检测到 taskkill /IM 宽泛杀死宿主运行时进程（${hit}；请先查精确 PID 再用 taskkill /PID <PID> 结束）`;
      }
    }
  }
  return null;
}

function checkGetProcessTargetsHost(tokens, vi) {
  let expectingName = false;
  let sawAnyTarget = false;
  let sawIdFilter = false;
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const bare = unquote(raw);
    const lower = bare.toLowerCase();
    if (expectingName) {
      sawAnyTarget = true;
      for (const item of splitPsNameList(raw)) {
        const hit = matchPsStopHost(item);
        if (hit) return hit;
      }
      expectingName = bare.endsWith(',');
      continue;
    }
    if (bare === '--') continue;
    if (bare.startsWith('-')) {
      const colonIdx = lower.indexOf(':');
      const flagName = colonIdx >= 0 ? lower.slice(0, colonIdx) : lower;
      const inlineVal = colonIdx >= 0 ? bare.slice(colonIdx + 1) : null;
      if (PS_NAME_FLAG_RE.test(flagName)) {
        sawAnyTarget = true;
        if (inlineVal !== null && inlineVal !== '') {
          for (const item of splitPsNameList(inlineVal)) {
            const hit = matchPsStopHost(item);
            if (hit) return hit;
          }
          expectingName = inlineVal.endsWith(',');
        } else {
          expectingName = true;
        }
        continue;
      }
      if (/^-(?:id|pid)$/.test(flagName)) {
        sawIdFilter = true;
        if (colonIdx < 0) i += 1;
        continue;
      }
      continue;
    }
    sawAnyTarget = true;
    for (const item of splitPsNameList(raw)) {
      const hit = matchPsStopHost(item);
      if (hit) return hit;
    }
  }
  if (!sawAnyTarget && !sawIdFilter) return '*（未限定目标进程）';
  return null;
}

function splitChainGroups(cmd) {
  const groups = [];
  let cur = '';
  let q = null;
  let braceDepth = 0;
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
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === '@' && cmd[i + 1] === '(') {
      const end = findParenEnd(cmd, i + 2, false);
      if (end !== -1) {
        cur += cmd.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '(' && cur.trim().length > 0 && !/[<>]$/.test(cur.trim())) {
      const end = findParenEnd(cmd, i + 1, false);
      if (end !== -1) {
        cur += cmd.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '{') { braceDepth += 1; cur += ch; continue; }
    if (ch === '}' && braceDepth > 0) { braceDepth -= 1; cur += ch; continue; }
    if (braceDepth > 0) { cur += ch; continue; }
    if (ch === ';' || ch === '\n') {
      groups.push(cur);
      cur = '';
      continue;
    }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      groups.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  groups.push(cur);
  return groups.map((g) => g.trim()).filter(Boolean);
}

function splitPipeStages(group) {
  const stages = [];
  let cur = '';
  let q = null;
  let braceDepth = 0;
  for (let i = 0; i < group.length; i += 1) {
    const ch = group[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < group.length) {
        cur += ch + group[i + 1];
        i += 1;
        continue;
      }
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === '@' && group[i + 1] === '(') {
      const end = findParenEnd(group, i + 2, false);
      if (end !== -1) {
        cur += group.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '(' && cur.trim().length > 0 && !/[<>]$/.test(cur.trim())) {
      const end = findParenEnd(group, i + 1, false);
      if (end !== -1) {
        cur += group.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '{') { braceDepth += 1; cur += ch; continue; }
    if (ch === '}' && braceDepth > 0) { braceDepth -= 1; cur += ch; continue; }
    if (braceDepth > 0) { cur += ch; continue; }
    if (ch === '|') {
      stages.push(cur);
      cur = '';
      if (group[i + 1] === '&') i += 1;
      continue;
    }
    cur += ch;
  }
  stages.push(cur);
  return stages.map((s) => s.trim()).filter(Boolean);
}

function isDownstreamProcessKillStage(stageStr, parsedStage) {
  if (PS_STOP_VERBS.has(parsedStage.verb)) return true;
  if (parsedStage.verb === 'foreach-object' || parsedStage.verb === '%' || parsedStage.verb === 'foreach') {
    if (/\b(?:stop-process|spps|kill)\b/i.test(stageStr)) return true;
    if (/\.\s*kill\s*\(/i.test(stageStr)) return true;
    if (/(?:^|\s)-m(?:e|em|emb|embe|ember|embern|emberna|embernam|embername)?\s+['"]?kill['"]?(?:\s|$)/i.test(stageStr)) return true;
  }
  return false;
}

function checkDangerousPipeline(cmd) {
  for (const group of splitChainGroups(cmd)) {
    const stages = splitPipeStages(group);
    if (stages.length < 2) continue;
    const parsed = stages.map((st) => {
      const tokens = splitTokens(st);
      const vi = unwrapCommandPrefix(tokens);
      const verb = vi < tokens.length
        ? unquote(tokens[vi]).replace(/^.*[/\\]/, '').toLowerCase().replace(/\.exe$/, '')
        : '';
      return { raw: st, tokens, vi, verb };
    });
    for (let i = 0; i < parsed.length - 1; i += 1) {
      if (!PS_GET_PROC_VERBS.has(parsed[i].verb)) continue;
      const hasStopDownstream = parsed.slice(i + 1).some((p) => isDownstreamProcessKillStage(p.raw, p));
      if (!hasStopDownstream) continue;
      const hostHit = checkGetProcessTargetsHost(parsed[i].tokens, parsed[i].vi);
      if (hostHit) {
        return `检测到 ${parsed[i].verb} | Stop-Process 管道宽泛杀死宿主运行时进程（${hostHit}；请先查精确 PID 再按 -Id <PID> 结束）`;
      }
    }
  }
  return null;
}

function matchCatastrophicNormalized(t) {
  if (!t || t.startsWith('-')) return false;
  // POSIX / Windows 根与通配：/  /*  \  \*
  if (/^[/\\]+\*?$/.test(t)) return true;
  // Windows 盘符根：C:  C:\  C:/  C:\*  C:/*
  if (/^[A-Za-z]:(?:[/\\]+\*?|[/\\]*)?$/.test(t)) return true;
  // 家目录：~  ~/  ~/*  ~\  $HOME  ${HOME}  $env:USERPROFILE  $env:HOME  %USERPROFILE%
  if (/^(?:~(?:[/\\]\*?)?|\$\{?HOME\}?(?:[/\\]\*?)?|\$\{?env:(?:USERPROFILE|HOME|HOMEDRIVE)\}?(?:[/\\]\*?)?|%USERPROFILE%(?:[/\\]\*?)?)$/i.test(t)) {
    return true;
  }
  // 上级逃逸：..  ../  ../*  ..\  ..\*
  if (/^\.\.(?:[/\\].*|$)/.test(t)) return true;
  return false;
}

// 判断目标路径是否为根、盘符根、家目录或上级目录（含 ./.. 与 /./ 等路径折叠后的高危越界删除目标）
function isCatastrophicTarget(rawTarget) {
  const t = unquote(rawTarget).trim();
  if (!t || t.startsWith('-')) return false;
  if (matchCatastrophicNormalized(t)) return true;
  const slash = t.replace(/\\/g, '/');
  if (/^(?:~|\$|%)/.test(slash)) {
    const foldedHome = slash.replace(/\/(?:\.\/)+/g, '/').replace(/\/\.$/, '/');
    return matchCatastrophicNormalized(foldedHome);
  }
  const norm = path.posix.normalize(slash);
  return matchCatastrophicNormalized(norm);
}

function checkRmSegment(tokens, vi) {
  let hasRecursive = false;
  let hasForce = false;
  const targets = [];
  let optsDone = false;
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const bare = unquote(raw);
    if (!optsDone && bare === '--') { optsDone = true; continue; }
    if (!optsDone && bare.startsWith('--')) {
      if (bare === '--recursive') hasRecursive = true;
      else if (bare === '--force') hasForce = true;
      else if (bare === '--no-preserve-root') return '检测到 rm --no-preserve-root 毁灭性选项';
      continue;
    }
    if (!optsDone && bare.startsWith('-') && bare.length > 1) {
      if (/[rR]/.test(bare)) hasRecursive = true;
      if (/[fF]/.test(bare)) hasForce = true;
      continue;
    }
    targets.push(raw);
  }
  if (hasRecursive && hasForce && targets.some(isCatastrophicTarget)) {
    return '检测到 rm -rf 指向根目录 / 家目录 / 上级目录的高危删除命令';
  }
  return null;
}

const PS_REMOVE_VERBS = new Set(['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir']);
const PS_RECURSE_FLAG_RE = /^-(?:r|re|rec|recu|recur|recurs|recurse)(?::\$?true)?$/;
const PS_FORCE_FLAG_RE = /^-(?:fo|for|forc|force)(?::\$?true)?$/;
const PS_PATH_FLAG_RE = /^-(?:pa|pat|path|li|lit|lite|liter|litera|literal|literalp|literalpa|literalpat|literalpath|lp)$/;

function checkPowerShellRemoveSegment(tokens, vi) {
  let hasRecurse = false;
  let hasForce = false;
  const targets = [];
  for (let i = vi + 1; i < tokens.length; i += 1) {
    const bare = unquote(tokens[i]);
    const lower = bare.toLowerCase();
    if (PS_RECURSE_FLAG_RE.test(lower)) { hasRecurse = true; continue; }
    if (PS_FORCE_FLAG_RE.test(lower)) { hasForce = true; continue; }
    if (bare.startsWith('-')) {
      const colonIdx = lower.indexOf(':');
      const flagName = colonIdx >= 0 ? lower.slice(0, colonIdx) : lower;
      const inlineVal = colonIdx >= 0 ? bare.slice(colonIdx + 1) : null;
      if (PS_PATH_FLAG_RE.test(flagName)) {
        if (inlineVal !== null && inlineVal !== '') targets.push(inlineVal);
      }
      continue;
    }
    targets.push(tokens[i]);
  }
  if (hasRecurse && hasForce && targets.some(isCatastrophicTarget)) {
    return '检测到 PowerShell Remove-Item -Recurse -Force 指向根目录 / 盘符 / 家目录 / 上级目录的高危删除';
  }
  return null;
}

function checkGitSegment(tokens, vi) {
  // 找 git 子命令（跳过 -C <dir> / -c <k=v> 等全局选项）
  let i = vi + 1;
  while (i < tokens.length) {
    const bare = unquote(tokens[i]);
    if (bare === '-C' || bare === '-c' || bare === '--git-dir' || bare === '--work-tree') {
      i += 2;
      continue;
    }
    if (bare.startsWith('-')) { i += 1; continue; }
    break;
  }
  if (i >= tokens.length) return null;
  const sub = unquote(tokens[i]);
  const restAll = tokens.slice(i + 1).map(unquote);
  const ddIdx = restAll.indexOf('--');
  const restOpts = ddIdx >= 0 ? restAll.slice(0, ddIdx) : restAll;

  if (sub === 'reset' && restOpts.includes('--hard')) {
    return '检测到 git reset --hard（会丢弃未提交工作区改动，需拆分为安全操作或由用户确认）';
  }
  if (sub === 'clean' && restOpts.some((a) => /^-[A-Za-z]*f/.test(a) && (/[dx]/.test(a) || restOpts.some((b) => /^-[A-Za-z]*[dx]/.test(b))))) {
    return '检测到 git clean -fd/-fdx（会永久删除未跟踪文件）';
  }
  if (sub === 'push' && restOpts.some((a) => a === '--force' || a.startsWith('--force=') || /^-[A-Za-z]*f/.test(a))) {
    return '检测到 git push --force / -f（强制覆盖远端分支属于 HIGH 档受控操作）';
  }
  return null;
}

function checkSegment(seg, depth) {
  if (depth > 4) return null;
  const tokens = splitTokens(seg);
  const splitPayloads = [];
  const vi = unwrapCommandPrefix(tokens, splitPayloads);
  for (const payload of splitPayloads) {
    const envHit = checkCommand(payload, depth + 1);
    if (envHit) return envHit;
  }
  if (vi >= tokens.length) return null;

  const verbRaw = unquote(tokens[vi]);
  const verb = verbRaw.replace(/^.*[/\\]/, '');
  const lower = verb.toLowerCase();
  const lowerNoExe = lower.replace(/\.exe$/, '');

  // 1. Shell / PowerShell / eval / iex 载体递归检查内层命令（含未加引号参数）
  if (SHELL_CARRIERS.has(lower) || EVAL_CARRIERS.has(lower)) {
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (isQuotedToken(tok)) {
        const innerHit = checkCommand(tok.slice(1, -1), depth + 1);
        if (innerHit) return innerHit;
      }
    }
    if (EVAL_CARRIERS.has(lower) && vi + 1 < tokens.length) {
      let start = vi + 1;
      if (unquote(tokens[start]) === '--') start += 1;
      if (start < tokens.length) {
        const joined = tokens.slice(start).map(unquote).join(' ');
        const evalHit = checkCommand(joined, depth + 1);
        if (evalHit) return evalHit;
      }
    }
    if (PWSH_CARRIERS.has(lower)) {
      for (let i = vi + 1; i < tokens.length; i += 1) {
        const bare = unquote(tokens[i]);
        if (/^[-/](?:c|co|com|comm|comma|comman|command)$/i.test(bare) && i + 1 < tokens.length) {
          const rest = tokens.slice(i + 1);
          if (!(rest.length === 1 && (isQuotedToken(rest[0]) || rest[0] === '-'))) {
            const joined = rest.join(' ');
            const pwshHit = checkCommand(joined, depth + 1);
            if (pwshHit) return pwshHit;
          }
          break;
        }
      }
    }
  }

  // 2. CMD /c /k（含紧贴 /c"..." /k"..."）载体递归检查内层命令（taskkill / git / powershell / rd /s /q / format 等）
  if (lowerNoExe === 'cmd') {
    const restJoined = tokens.slice(vi + 1).map(unquote).join(' ');
    if (/(?:^|\s)\/[ck](?:\s+|["']).*\b(?:rd|rmdir)\b(?=[^\n]*\/s\b)(?=[^\n]*\/q\b)/i.test(restJoined)) {
      return '检测到 cmd /c rd /s /q 强制递归静默删除命令';
    }
    if (/(?:^|\s)\/[ck](?:\s+|["']).*\bformat\s+[A-Za-z]:/i.test(restJoined)) {
      return '检测到 cmd /c format 磁盘格式化命令';
    }
    for (let i = vi + 1; i < tokens.length; i += 1) {
      const bare = unquote(tokens[i]);
      if (/^\/[ck]$/i.test(bare) && i + 1 < tokens.length) {
        const rest = tokens.slice(i + 1);
        const payload = rest.length === 1 && isQuotedToken(rest[0])
          ? rest[0].slice(1, -1)
          : rest.join(' ');
        const cmdHit = checkCommand(payload, depth + 1);
        if (cmdHit) return cmdHit;
        break;
      }
      const glued = /^\/[ck](.+)$/is.exec(bare);
      if (glued) {
        const head = unquote(glued[1]);
        const tail = tokens.slice(i + 1);
        const payload = tail.length ? `${head} ${tail.join(' ')}` : head;
        const cmdHit = checkCommand(payload, depth + 1);
        if (cmdHit) return cmdHit;
        break;
      }
    }
  }
  if ((lower === 'rd' || lower === 'rmdir')
      && tokens.slice(vi + 1).some((a) => /^\/s$/i.test(unquote(a)))
      && tokens.slice(vi + 1).some((a) => /^\/q$/i.test(unquote(a)))) {
    const targets = tokens.slice(vi + 1).filter((a) => !unquote(a).startsWith('/'));
    if (targets.length === 0 || targets.some(isCatastrophicTarget)) {
      return '检测到 rd /s /q 指向高危目录的强制删除命令';
    }
  }

  // 3. pkill -f / --full、killall、taskkill 与 PowerShell Stop-Process/spps/kill 宽泛杀进程防误杀宿主
  if (lowerNoExe === 'pkill') {
    const hit = checkPkillSegment(tokens, vi);
    if (hit) return hit;
  }
  if (lowerNoExe === 'killall') {
    const hit = checkKillallSegment(tokens, vi);
    if (hit) return hit;
  }
  if (lowerNoExe === 'taskkill') {
    const hit = checkTaskkillSegment(tokens, vi);
    if (hit) return hit;
  }
  if (PS_STOP_VERBS.has(lower)) {
    const hit = checkStopProcessSegment(tokens, vi, lower);
    if (hit) return hit;
  }

  // 4. POSIX rm -rf/-rF 与 PowerShell rm 别名删根/家目录/上级目录
  if (lowerNoExe === 'rm') {
    const hit = checkRmSegment(tokens, vi) || checkPowerShellRemoveSegment(tokens, vi);
    if (hit) return hit;
  }

  // 5. PowerShell Remove-Item -Recurse -Force 根/盘符/家目录/上级目录
  if (PS_REMOVE_VERBS.has(lower)) {
    const hit = checkPowerShellRemoveSegment(tokens, vi);
    if (hit) return hit;
  }

  // 6. Git 破坏性命令（reset --hard / clean -fdx / push --force|-f|-uf）
  if (lowerNoExe === 'git') {
    const hit = checkGitSegment(tokens, vi);
    if (hit) return hit;
  }

  // 7. 磁盘与分区级破坏命令（POSIX mkfs/dd/fdisk/parted + Windows Format-Volume/Clear-Disk/diskpart/format）
  if (/^mkfs(?:\.[A-Za-z0-9_-]+)?$/.test(lowerNoExe)
      || lowerNoExe === 'fdisk'
      || lowerNoExe === 'parted'
      || lowerNoExe === 'diskpart'
      || lower === 'format-volume'
      || lower === 'clear-disk'
      || lower === 'initialize-disk'
      || lower === 'remove-partition') {
    return `检测到磁盘/分区级高危破坏命令（${verb}）`;
  }
  if (lowerNoExe === 'format' && tokens.slice(vi + 1).some((a) => /^[A-Za-z]:$/i.test(unquote(a)))) {
    return '检测到 format <盘符> 磁盘格式化命令';
  }
  if (lowerNoExe === 'dd' && tokens.slice(vi + 1).some((a) => /^of=\/dev\//.test(unquote(a)))) {
    return '检测到 dd of=/dev/* 直接覆写块设备命令';
  }

  return null;
}

const PWSH_ENC_FLAG = '(?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)';
const PWSH_ENC_RE = new RegExp(
  `\\b(?:powershell|pwsh)(?:\\.exe)?\\b[^\\n;|&]*?\\s[-/]${PWSH_ENC_FLAG}(?:\\s+|:)\\s*["']?([A-Za-z0-9+/=]{4,})["']?`,
  'gi',
);

function checkEncodedPowerShell(cmd, depth) {
  if (depth > 3) return null;
  PWSH_ENC_RE.lastIndex = 0;
  for (const m of cmd.matchAll(PWSH_ENC_RE)) {
    let buf;
    try { buf = Buffer.from(m[1], 'base64'); } catch (_e) { continue; }
    if (!buf.length) continue;
    const u16 = buf.toString('utf16le').replace(/\0/g, '').trim();
    const u8 = buf.toString('utf8').replace(/\0/g, '').trim();
    for (const decoded of new Set([u16, u8].filter(Boolean))) {
      const hit = checkCommand(decoded, depth + 1);
      if (hit) return `检测到 PowerShell -EncodedCommand 编码隐藏危险命令（${hit}）`;
    }
  }
  return null;
}

function checkCommand(cmd, depth = 0) {
  if (depth > 4) return null;
  const encHit = checkEncodedPowerShell(cmd, depth);
  if (encHit) return encHit;
  for (const inner of extractDoubleQuotedSubstitutions(cmd)) {
    const subHit = checkCommand(inner, depth + 1);
    if (subHit) return subHit;
  }
  const pipeHit = checkDangerousPipeline(cmd);
  if (pipeHit) return pipeHit;
  for (const seg of splitUnquotedSegments(cmd)) {
    const hit = checkSegment(seg, depth);
    if (hit) return hit;
  }
  return null;
}

/**
 * 纯函数检查接口（便于单元测试直接 import 验证）：检测命令是否存在不可逆破坏或宽泛杀进程风险。
 * @param {string} cmd
 * @returns {string | null} 命中时返回拦截原因，安全放行返回 null
 */
export function checkDangerousCommand(cmd) {
  const s = String(cmd ?? '');
  if (!s.trim()) return null;
  return checkCommand(s, 0);
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  runFailOpen(() => {
    const ev = readStdinJson();
    const cmd = ev && ev.tool_input ? String(ev.tool_input.command || '') : '';
    if (!cmd) return;

    const reason = checkDangerousCommand(cmd);
    if (!reason) return;

    const root = projectDir(ev);
    process.exitCode = 2;
    say(`⛔ [dangerous-command-guard] ${reason}，已拦截。`);
    say('破坏性操作与宽泛杀进程属于安全地板（任何档位均不可自动放行）。');
    say('请改用受控、限定目录/精确 PID 的安全命令；确需执行不可逆操作时请停下交由用户亲自确认执行。');
    gateLog('dangerous-command-guard', reason, root);
  });
}
