#!/usr/bin/env node
/**
 * notion-brain — index, digest and sync state for Claude Code session transcripts.
 *
 *   node brain.mjs index   [--all] [--since YYYY-MM-DD] [--include-active] [--json]
 *   node brain.mjs digest  <id|prefix>... [--full] [--max N]
 *   node brain.mjs pending [--exclude <sid>] [--include-active] [--count]
 *   node brain.mjs claim   --by <sid> [--exclude <sid>] [--limit N] [--include-active]
 *   node brain.mjs mark    <id|prefix>... --status synced|skipped [--topic "Name"] [--url <notion-url>]
 *   node brain.mjs release --by <sid>
 *   node brain.mjs current                  newest transcript (best guess for "this session")
 *   node brain.mjs config  [key=value ...]  read / set the Notion IDs
 *   node brain.mjs hook                     UserPromptSubmit hook (JSON on stdin)
 *
 * Everything this script prints or caches goes through redact(), so secrets that
 * appear in transcripts never reach the model or Notion.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const HOME = os.homedir();
const PROJECTS = process.env.CLAUDE_PROJECTS_DIR || path.join(HOME, '.claude', 'projects');
const DATA = process.env.NOTION_BRAIN_DIR || path.join(HOME, '.claude', 'notion-brain');
const F = {
  state: path.join(DATA, 'state.json'),
  cache: path.join(DATA, 'index-cache.json'),
  config: path.join(DATA, 'config.json'),
  lock: path.join(DATA, '.lock'),
};
const CACHE_VERSION = 6;
const FORK_WINDOW_MS = 10 * 60 * 1000;  // same first prompt started within this window = fork
const TRIVIAL_COMMANDS = /^\/(usage|login|logout|mcp|status|cost|help|config|model|clear|remote-control|doctor|context|memory|resume|exit|theme|fast|effort|plugin)\b/i;
const IDLE_CAP_MS = 5 * 60 * 1000;      // gaps longer than this don't count as active time
const ACTIVE_MS = 30 * 60 * 1000;       // last message this recent = probably still open
// Last real activity: the newest message timestamp in the transcript. File mtime is only a
// fallback, because other tools touch transcripts without adding anything.
const lastActive = (e) => e.summary?.end || e.mtimeMs;
const CLAIM_TTL_MS = 30 * 60 * 1000;    // a claim older than this is abandoned
const CHANGED_MIN_BYTES = 20 * 1024;    // fast-path growth threshold for "changed"
const QUICK_PARSE_MAX = 3 * 1024 * 1024;

// ---------------------------------------------------------------- redaction
const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{10,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]'],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, '[REDACTED]'],
  [/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/\bsbp_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bntn_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bsecret_[A-Za-z0-9]{30,}/g, '[REDACTED]'],
  [/\bhf_[A-Za-z0-9]{30,}/g, '[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{16,}/gi, '$1 [REDACTED]'],
  [/((?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|client[_-]?secret|access[_-]?key|auth[_-]?key|private[_-]?key|download_token)["']?\s*[:=]\s*["']?)((?!\[REDACTED)[^\s"',;)}\]]{6,})/gi, '$1[REDACTED]'],
  [/(\b(?:password|passcode|passwd|pass|pwd|pin|otp|mpin|upi pin)\b\s*(?:is\b|[-:=])\s*)((?!\[REDACTED)\S+)/gi, '$1[REDACTED]'],
  [/(\b(?:dob|d\.o\.b|date of birth|birth ?date)\b\s*(?:is\b|[-:=])?\s*)(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4})/gi, '$1[REDACTED]'],
  [/(?<![\w.-])(?:\+?91[\s-]?)?[6-9]\d{9}(?![\w-])/g, '[REDACTED PHONE]'],
  [/(?<![\w.-])\+\d{1,3}[\s-]?\d{3,5}[\s-]?\d{3,5}[\s-]?\d{0,5}(?![\w-])/g, '[REDACTED PHONE]'],
  [/\b(?:\d{4}[\s-]?){3}\d{4}\b/g, '[REDACTED CARD]'],
  // high-entropy standalone tokens (topics, keys, codes) — mixed case + digits, not inside a URL path
  [/(?<![\/=#?&.@\w-])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}(?![\w-])/g, '[REDACTED TOKEN]'],
  [/(\b(?:ntfy|topic)\b[^\n]{0,40}?)\b([a-z]+-[A-Za-z0-9]{16,})\b/gi, '$1[REDACTED TOKEN]'],
  [/\b\d{4}\s?\d{4}\s?\d{4}\b(?=.*\baadhaar\b)/gi, '[REDACTED]'],
  [/(https?:\/\/)[^\/\s:@]+:[^\/\s@]+@/g, '$1[REDACTED]@'],
  [/([?&](?:key|token|secret|sig|signature|access_token|api_key|code)=)[^&\s)"']+/gi, '$1[REDACTED]'],
];
export function redact(s) {
  let t = String(s ?? '');
  for (const [re, rep] of REDACTIONS) t = t.replace(re, rep);
  return t;
}

// ---------------------------------------------------------------- small helpers
const clip = (s, n) => {
  s = String(s ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > n ? s.slice(0, Math.max(0, n - 1)).trimEnd() + '…' : s;
};
const oneLine = (s, n) => clip(String(s ?? '').replace(/\s+/g, ' '), n);
const pad = (n) => String(n).padStart(2, '0');
const fmtLocal = (ms) => {
  if (!ms) return '?';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const isoLocal = (ms) => {
  if (!ms) return null;
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
};
const pushCap = (arr, v, cap) => { if (v && !arr.includes(v) && arr.length < cap) arr.push(v); };

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify(obj, null, 1);
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, body); fs.renameSync(tmp, file); }
  catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(file, body); }
}
function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function withLock(fn, { waitMs = 10000 } = {}) {
  fs.mkdirSync(DATA, { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { fs.closeSync(fs.openSync(F.lock, 'wx')); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(F.lock).mtimeMs > 60000) fs.unlinkSync(F.lock); } catch {}
      if (Date.now() > deadline) throw new Error('notion-brain state is locked by another process');
      sleepMs(100);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(F.lock); } catch {} }
}
const loadState = () => {
  const s = readJSON(F.state, {});
  s.sessions ??= {}; s.claims ??= {}; s.notified ??= [];
  return s;
};

// ---------------------------------------------------------------- transcript parsing
function forEachLine(file, cb) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const dec = new StringDecoder('utf8');
  let rest = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const lines = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop();
      for (const l of lines) cb(l);
    }
    rest += dec.end();
    if (rest) cb(rest);
  } finally { fs.closeSync(fd); }
}

const SKIP_PREFIXES = ['{"type":"api-request', '{"type":"data-flow', '{"type":"file-history-snapshot',
  '{"type":"atis', '{"type":"queue-operation', '{"type":"tools-used', '{"type":"session-owner'];

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}
const hasImage = (c) => Array.isArray(c) && c.some((b) => b && b.type === 'image');

function cleanPrompt(raw) {
  let t = String(raw || '');
  const cmd = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = (t.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
    return { kind: 'command', text: `${cmd[1].trim()} ${args.trim()}`.trim() };
  }
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .trim();
  if (!t) return null;
  if (/^<task-notification>/.test(t)) return null;
  if (/^\[Request interrupted/.test(t)) return { kind: 'interrupt', text: '' };
  if (/^This session is being continued from a previous conversation/.test(t)) return { kind: 'compaction', text: '' };
  t = t.replace(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g, (_, body) => `[pasted ${body.length} chars: ${oneLine(body, 160)}]`);
  return { kind: 'prompt', text: t };
}

function mcpServer(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return null;
  return m[1].replace(/^claude_ai_/, '').replace(/^plugin_[^_]+_/, '');
}

function noteTool(s, b, skills) {
  const name = b.name || '?';
  const inp = b.input || {};
  const srv = mcpServer(name);
  if (srv) s.mcp[srv] = (s.mcp[srv] || 0) + 1;
  else s.tools[name] = (s.tools[name] || 0) + 1;
  switch (name) {
    case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': {
      const fp = inp.file_path || inp.notebook_path;
      if (fp && (s.files[fp] || Object.keys(s.files).length < 300)) {
        s.files[fp] = s.files[fp] === 'W' || name === 'Write' ? 'W' : 'E';
      }
      break;
    }
    case 'Bash': case 'PowerShell':
      if (inp.description) pushCap(s.actions, redact(oneLine(inp.description, 140)), 80);
      break;
    case 'Skill':
      if (inp.skill) skills.add(String(inp.skill));
      break;
    case 'Agent': case 'Task':
      pushCap(s.subagents, redact(oneLine(inp.description || inp.subagent_type || 'agent', 100)), 30);
      break;
    default:
  }
}

export function summarize(file) {
  const s = {
    id: path.basename(file, '.jsonl'), title: '', agentName: '', cwd: '', branch: '', entrypoint: '',
    platforms: [], start: null, end: null, activeMs: 0, humanTurns: 0, automated: false,
    prompts: [], tools: {}, mcp: {}, skills: [], files: {}, actions: [], subagents: [], links: [],
    cost: 0, linesAdded: 0, linesRemoved: 0, models: [], interrupts: 0, compactions: 0, images: 0,
  };
  const seenTool = new Set(); const platforms = new Set(); const models = new Set(); const skills = new Set();
  const noteLinks = (text) => {
    for (const m of String(text).matchAll(/https?:\/\/[^\s<>()"'`\]]+/g)) {
      const url = m[0].replace(/[.,;:!?*_]+$/, '');
      if (/localhost|127\.0\.0\.1|anthropic\.com\/(?:docs|news)|code\.claude\.com|\.png$|\.jpg$/i.test(url)) continue;
      pushCap(s.links, redact(url), 40);
    }
  };
  let lastTs = 0; let lastReply = '';
  const touch = (ts) => {
    const t = Date.parse(ts);
    if (!t) return;
    if (!s.start || t < s.start) s.start = t;
    if (!s.end || t > s.end) s.end = t;
    if (lastTs && t > lastTs) s.activeMs += Math.min(t - lastTs, IDLE_CAP_MS);
    if (t > lastTs) lastTs = t;
  };
  const flushReply = () => {
    if (s.prompts.length && lastReply) s.prompts[s.prompts.length - 1].reply = redact(clip(lastReply, 2500));
    lastReply = '';
  };

  forEachLine(file, (line) => {
    if (!line || SKIP_PREFIXES.some((p) => line.startsWith(p))) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    switch (o.type) {
      case 'custom-title': if (o.customTitle) s.title = redact(oneLine(o.customTitle, 140)); return;
      case 'agent-name': if (o.agentName) s.agentName = redact(oneLine(o.agentName, 80)); return;
      case 'relocated': if (o.relocatedCwd) s.cwd = o.relocatedCwd; return;
      case 'cost-state':
        s.cost = Math.max(s.cost, Number(o.totalCostUSD) || 0);
        s.linesAdded = Math.max(s.linesAdded, Number(o.totalLinesAdded) || 0);
        s.linesRemoved = Math.max(s.linesRemoved, Number(o.totalLinesRemoved) || 0);
        for (const m of Object.keys(o.modelUsage || {})) models.add(m);
        return;
      case 'user': case 'assistant': case 'system': break;
      default: return;
    }
    if (o.isSidechain) return;
    if (o.timestamp) touch(o.timestamp);
    if (!s.cwd && o.cwd) s.cwd = o.cwd;
    if (!s.branch && o.gitBranch && o.gitBranch !== 'HEAD') s.branch = o.gitBranch;
    if (!s.entrypoint && o.entrypoint) s.entrypoint = o.entrypoint;
    if (o.clientPlatform) platforms.add(o.clientPlatform);

    if (o.type === 'assistant') {
      const m = o.message || {};
      if (m.model && !String(m.model).startsWith('<')) models.add(m.model);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (!b) continue;
        if (b.type === 'text' && b.text && b.text.trim()) { lastReply = b.text; noteLinks(b.text); }
        else if (b.type === 'tool_use') {
          if (b.id && seenTool.has(b.id)) continue;
          if (b.id) seenTool.add(b.id);
          noteTool(s, b, skills);
        }
      }
      return;
    }
    if (o.type !== 'user' || o.isMeta) return;
    const c = o.message && o.message.content;
    if (Array.isArray(c) && c.length && c.every((b) => b && b.type === 'tool_result')) return;
    const origin = o.turnOrigin;
    if (origin === 'task_notification') return;
    const img = hasImage(c);
    const cp = cleanPrompt(textOf(c));
    if (!cp && !img) return;
    if (cp && cp.kind === 'interrupt') { s.interrupts++; return; }
    if (cp && cp.kind === 'compaction') { s.compactions++; return; }
    flushReply();
    const kind = origin === 'peer' ? 'peer' : origin === 'sdk' ? 'sdk' : (cp ? cp.kind : 'prompt');
    if (kind === 'sdk') s.automated = true;
    if (kind === 'prompt' || kind === 'command') s.humanTurns++;
    if (img) s.images++;
    if (cp) noteLinks(cp.text);
    s.prompts.push({
      t: Date.parse(o.timestamp) || null, kind,
      text: redact(clip(`${cp ? cp.text : ''}${img ? ' [image attached]' : ''}`, 3000)),
    });
  });
  flushReply();
  if (s.entrypoint === 'sdk-cli') s.automated = true;
  s.platforms = [...platforms];
  s.models = [...models].filter((m) => !/synthetic/i.test(m));
  s.skills = [...skills];
  return s;
}

// ---------------------------------------------------------------- scanning + cache
export function scanSessions() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(PROJECTS, d.name);
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const f of ents) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, f.name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      out.push({ id: f.name.slice(0, -6), file, projectDir: d.name, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

function loadCache() {
  const c = readJSON(F.cache, null);
  return c && c.v === CACHE_VERSION ? c : { v: CACHE_VERSION, entries: {} };
}
function cachedSummary(cache, e, { parse = true, maxBytes = Infinity } = {}) {
  const hit = cache.entries[e.id];
  if (hit && hit.size === e.size) return hit.summary; // jsonl is append-only: same size = same content
  if (!parse || e.size > maxBytes) return null;
  let summary;
  try { summary = summarize(e.file); } catch { return null; }
  cache.entries[e.id] = { size: e.size, mtimeMs: e.mtimeMs, summary };
  cache.dirty = true;
  return summary;
}
function saveCache(cache) {
  if (!cache.dirty) return;
  delete cache.dirty;
  writeJSON(F.cache, cache);
}
function allSummaries({ parse = true } = {}) {
  const cache = loadCache();
  const entries = scanSessions();
  for (const e of entries) e.summary = cachedSummary(cache, e, { parse });
  saveCache(cache);
  assignForks(entries);
  return entries;
}

// Desktop forks/relocations copy a transcript: same first prompt, same start, then they diverge.
// Group them so one conversation becomes one Notion row. primary = most human turns, then latest end.
function assignForks(entries) {
  const byPrompt = new Map();
  for (const e of entries) {
    const s = e.summary;
    const p = s && s.prompts.find((x) => x.kind !== 'command');
    if (!p || !s.start) continue;
    const k = oneLine(p.text, 200);
    if (!byPrompt.has(k)) byPrompt.set(k, []);
    byPrompt.get(k).push(e);
  }
  for (const list of byPrompt.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.summary.start - b.summary.start);
    let cluster = [];
    const flush = () => {
      if (cluster.length > 1) {
        const primary = [...cluster].sort((a, b) => (b.summary.humanTurns - a.summary.humanTurns) || (b.summary.end - a.summary.end))[0];
        for (const e of cluster) { e.group = cluster.map((x) => x.id); if (e !== primary) e.forkOf = primary.id; }
      }
      cluster = [];
    };
    for (const e of list) {
      if (cluster.length && e.summary.start - cluster[0].summary.start > FORK_WINDOW_MS) flush();
      cluster.push(e);
    }
    flush();
  }
}

function trivialReason(s) {
  if (!s) return null;
  const toolUses = Object.values(s.tools).reduce((a, b) => a + b, 0) + Object.values(s.mcp).reduce((a, b) => a + b, 0);
  if (s.humanTurns === 0 && s.prompts.length === 0) return 'empty';
  if (s.prompts.length && /^\s*You are the unattended auto-sync/i.test(s.prompts[0].text || '')) return 'auto-sync run';
  if (s.humanTurns === 0 && Object.keys(s.files).length === 0) return 'automated';
  if (s.prompts.length && s.prompts.every((p) => p.kind === 'command' && TRIVIAL_COMMANDS.test(p.text)) && toolUses === 0) return 'command-only';
  return null;
}

export function projectLabel(cwd, projectDir = '') {
  const p = String(cwd || '').replace(/[\\/]+$/, '');
  if (/scratch-workspaces|[\\/]scratch[\\/]/i.test(p) || /scratch-workspaces/i.test(projectDir)) return 'scratch';
  if (!p) return projectDir;
  if (p.toLowerCase() === HOME.toLowerCase()) return '~';
  return path.basename(p) || p;
}

function statusOf(e, state, now, { includeActive = false } = {}) {
  const s = e.summary;
  const st = state.sessions[e.id];
  const claim = state.claims[e.id];
  if (claim && now - claim.at < CLAIM_TTL_MS) return 'claimed';
  if (!st && trivialReason(s)) return 'trivial';
  const active = !includeActive && now - lastActive(e) < ACTIVE_MS;
  if (!st) return active ? 'active' : 'new';
  const grew = s ? s.humanTurns > (st.humanTurns ?? 0) : e.size - (st.size || 0) > CHANGED_MIN_BYTES;
  if (grew) return active ? 'active' : 'changed';
  return st.status;
}
const isPending = (status) => status === 'new' || status === 'changed';

function resolveIds(entries, ids) {
  const out = [];
  for (const raw of ids) {
    const id = String(raw).trim();
    const hits = entries.filter((e) => e.id === id || e.id.startsWith(id));
    if (hits.length === 1) out.push(hits[0]);
    else if (!hits.length) console.error(`no session matches "${id}"`);
    else console.error(`"${id}" is ambiguous (${hits.length} matches)`);
  }
  return out;
}

// ---------------------------------------------------------------- rendering
const topN = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(', ');
const relPath = (fp, cwd) => {
  if (cwd && fp.toLowerCase().startsWith(cwd.toLowerCase())) return fp.slice(cwd.length).replace(/^[\\/]+/, '') || fp;
  return fp.replace(HOME, '~');
};
function sourceLabel(s) {
  if (s.automated) return 'Automated';
  if (s.platforms.includes('android')) return 'Phone';
  if (s.entrypoint === 'cli') return 'CLI';
  return 'Desktop';
}

function indexRow(e, status) {
  const s = e.summary || {};
  const first = (s.prompts || []).find((p) => p.kind === 'prompt' || p.kind === 'sdk' || p.kind === 'peer') || (s.prompts || [])[0];
  return {
    id: e.id, status, start: isoLocal(s.start), end: isoLocal(s.end), when: fmtLocal(s.start),
    activeMin: Math.round((s.activeMs || 0) / 60000), prompts: s.humanTurns || 0, cost: +(s.cost || 0).toFixed(2),
    linesAdded: s.linesAdded || 0, linesRemoved: s.linesRemoved || 0, project: projectLabel(s.cwd, e.projectDir),
    cwd: s.cwd || '', source: s.prompts ? sourceLabel(s) : '', title: s.title || '', agentName: s.agentName || '',
    first: first ? redact(oneLine(first.text, 220)) : '', mcp: Object.keys(s.mcp || {}), skills: s.skills || [],
    files: Object.keys(s.files || {}).length, forkOf: e.forkOf || '', group: e.group || [e.id],
  };
}

const sharedPrefix = (a, b) => {
  let k = 0;
  while (k < a.prompts.length && k < b.prompts.length && a.prompts[k].text === b.prompts[k].text) k++;
  return k;
};

function digest(e, { full = false, max = full ? 24000 : 6000, primary = null } = {}) {
  const s = e.summary;
  if (!s) return `## ${e.id}\n(could not parse transcript)\n`;
  const L = [];
  const first = s.prompts.find((p) => p.kind !== 'command') || s.prompts[0];
  L.push(`## ${s.title || oneLine(first ? first.text : e.id, 90)}`);
  L.push(`- Session: ${s.id}${e.forkOf ? ` (fork of ${e.forkOf} — same conversation, log it on the same Notion row)` : ''}${!e.forkOf && e.group && e.group.length > 1 ? ` (primary of fork group: ${e.group.join(', ')})` : ''}`);
  L.push(`- When: ${fmtLocal(s.start)} → ${fmtLocal(s.end)} · active ≈ ${Math.round(s.activeMs / 60000)} min · start ${isoLocal(s.start)}`);
  L.push(`- Where: ${s.cwd || e.projectDir}${s.branch ? ` (git ${s.branch})` : ''} · source ${sourceLabel(s)}${s.agentName ? ` · agent "${s.agentName}"` : ''}`);
  L.push(`- Numbers: ${s.humanTurns} prompts · $${s.cost.toFixed(2)} · +${s.linesAdded}/−${s.linesRemoved} lines${s.images ? ` · ${s.images} images` : ''}${s.interrupts ? ` · ${s.interrupts} interrupts` : ''}${s.compactions ? ` · ${s.compactions} compactions` : ''}`);
  if (s.models.length) L.push(`- Models: ${s.models.join(', ')}`);
  const tools = topN(s.tools, 10);
  if (tools) L.push(`- Tools: ${tools}`);
  const mcp = topN(s.mcp, 10);
  if (mcp) L.push(`- Connectors: ${mcp}`);
  if (s.skills.length) L.push(`- Skills: ${s.skills.join(', ')}`);
  if (s.subagents.length) L.push(`- Subagents: ${s.subagents.slice(0, full ? 30 : 6).join(' | ')}`);
  const files = Object.entries(s.files);
  if (files.length) {
    const shown = files.slice(0, full ? 40 : 14).map(([fp, k]) => `${k === 'W' ? '+' : '~'}${relPath(fp, s.cwd)}`);
    L.push(`- Files (${files.length}, + new ~ edited): ${shown.join(', ')}${files.length > shown.length ? ', …' : ''}`);
  }
  if (s.actions.length) L.push(`- Commands: ${s.actions.slice(0, full ? 80 : 12).join(' | ')}`);
  if (s.links.length) L.push(`- Links: ${s.links.slice(0, full ? 40 : 10).join(' ')}`);

  const skip = primary && primary.summary ? sharedPrefix(s, primary.summary) : 0;
  if (skip) L.push(`- First ${skip} messages are identical to ${primary.id.slice(0, 8)}; only the divergent part is shown.`);
  const ps = s.prompts.slice(skip);
  let pick = ps.map((p, i) => i);
  if (!full && ps.length > 16) {
    const mid = [];
    for (let k = 1; k <= 6; k++) mid.push(Math.round(4 + (k * (ps.length - 9)) / 7));
    pick = [...new Set([0, 1, 2, 3, ...mid, ps.length - 4, ps.length - 3, ps.length - 2, ps.length - 1])].sort((a, b) => a - b);
  }
  L.push('', `### Conversation (${ps.length} messages${pick.length < ps.length ? `, ${pick.length} shown` : ''})`);
  let prev = -1;
  for (const i of pick) {
    const p = ps[i];
    if (i - prev > 1) L.push(`  … ${i - prev - 1} more …`);
    prev = i;
    const tag = p.kind === 'command' ? 'cmd' : p.kind === 'peer' ? 'from another session' : p.kind === 'sdk' ? 'automated' : 'user';
    const time = p.t ? fmtLocal(p.t).slice(5) : '';
    L.push(`${i + 1 + skip}. [${time} ${tag}] ${clip(p.text, full ? 1500 : 420)}`);
    const isLast = i === ps.length - 1;
    if (p.reply && (full || isLast)) L.push(`   ↳ Claude: ${clip(p.reply, isLast ? 2000 : 700).replace(/\n/g, '\n     ')}`);
  }
  let out = redact(L.join('\n'));
  if (out.length > max) out = `${out.slice(0, max - 40)}\n… [digest truncated at ${max} chars]`;
  return `${out}\n`;
}

// ---------------------------------------------------------------- args
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; } else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

// ---------------------------------------------------------------- commands
const cmds = {
  index(a) {
    const now = Date.now();
    const state = loadState();
    const since = a.since ? Date.parse(a.since) : 0;
    const rows = allSummaries()
      .map((e) => indexRow(e, statusOf(e, state, now, { includeActive: !!a['include-active'] })))
      .filter((r) => (a.all ? true : r.status !== 'trivial') && (!since || Date.parse(r.start || 0) >= since))
      .sort((x, y) => String(x.start).localeCompare(String(y.start)));
    if (a.json) return console.log(JSON.stringify(rows, null, 1));
    for (const r of rows) {
      console.log(`${r.id.slice(0, 8)}  ${r.when}  ${String(r.activeMin).padStart(4)}m ${String(r.prompts).padStart(3)}p  [${r.project}]  ${r.status.padEnd(7)}${r.forkOf ? ` fork-of:${r.forkOf.slice(0, 8)}` : ''}  ${r.title ? `«${r.title}» ` : ''}${r.first}`);
    }
    console.log(`\n${rows.length} sessions`);
  },

  digest(a) {
    const entries = allSummaries();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const picked = resolveIds(entries, a._);
    const max = a.max ? Number(a.max) : undefined;
    for (const e of picked) {
      const primary = e.forkOf ? byId.get(e.forkOf) : null;
      console.log(digest(e, { full: !!a.full, primary, ...(max ? { max } : {}) }));
    }
  },

  // Ready-made Notion property values for the Sessions database (one object per fork group).
  props(a) {
    const entries = allSummaries();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const seen = new Set(); const out = [];
    for (const e of resolveIds(entries, a._)) {
      const members = (e.group || [e.id]).map((id) => byId.get(id)).filter(Boolean);
      const primary = members.find((m) => !m.forkOf) || e;
      if (seen.has(primary.id)) continue;
      seen.add(primary.id);
      const ps = primary.summary;
      if (!ps) continue;
      let turns = ps.humanTurns; let activeMs = ps.activeMs; const files = new Set(Object.keys(ps.files));
      let start = ps.start; let end = ps.end;
      for (const m of members) {
        if (m === primary || !m.summary) continue;
        const k = sharedPrefix(m.summary, ps);
        turns += Math.max(0, m.summary.prompts.slice(k).filter((p) => p.kind === 'prompt' || p.kind === 'command').length);
        activeMs = Math.max(activeMs, m.summary.activeMs);
        for (const f of Object.keys(m.summary.files)) files.add(f);
        start = Math.min(start, m.summary.start || start); end = Math.max(end, m.summary.end || end);
      }
      const first = ps.prompts.find((p) => p.kind !== 'command') || ps.prompts[0];
      out.push({
        id: primary.id,
        Session: ps.title || oneLine(first ? first.text : primary.id, 70),
        'date:Date:start': isoLocal(start), 'date:Date:end': isoLocal(end), 'date:Date:is_datetime': 1,
        'Active hours': Math.round((activeMs / 3600000) * 10) / 10,
        Prompts: turns, 'Files changed': files.size, Source: sourceLabel(ps),
        'Project folder': redact(ps.cwd && projectLabel(ps.cwd, primary.projectDir) !== 'scratch' ? ps.cwd : ''),
        'Session ID': members.map((m) => m.id).join(', '),
      });
    }
    console.log(JSON.stringify(out, null, a.pretty ? 1 : 0));
  },

  pending(a) {
    const now = Date.now();
    const state = loadState();
    const rows = allSummaries()
      .filter((e) => e.id !== a.exclude)
      .map((e) => indexRow(e, statusOf(e, state, now, { includeActive: !!a['include-active'] })))
      .filter((r) => isPending(r.status))
      .sort((x, y) => String(x.start).localeCompare(String(y.start)));
    if (a.count) return console.log(rows.length);
    if (a.json) return console.log(JSON.stringify(rows, null, 1));
    for (const r of rows) console.log(`${r.id}  ${r.when}  ${r.status}  [${r.project}]  ${r.title ? `«${r.title}» ` : ''}${oneLine(r.first, 120)}`);
    console.log(`${rows.length} pending`);
  },

  claim(a) {
    if (!a.by) throw new Error('claim needs --by <sessionId> (your current session id, or any unique label)');
    const limit = a.limit ? Number(a.limit) : 12;
    const now = Date.now();
    const entries = allSummaries();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const { got, skipped } = withLock(() => {
      const state = loadState();
      for (const [id, c] of Object.entries(state.claims)) if (now - c.at >= CLAIM_TTL_MS) delete state.claims[id];
      const got = []; let skipped = 0; const taken = new Set();
      const sorted = [...entries].sort((x, y) => (x.summary?.start || 0) - (y.summary?.start || 0));
      for (const e of sorted) {
        if (e.id === a.exclude || taken.has(e.id)) continue;
        const st = statusOf(e, state, now, { includeActive: !!a['include-active'] });
        if (st === 'trivial') {
          state.sessions[e.id] = { status: 'skipped', reason: trivialReason(e.summary), syncedAt: new Date(now).toISOString(), size: e.size, mtimeMs: e.mtimeMs, humanTurns: e.summary?.humanTurns ?? 0 };
          skipped++;
          continue;
        }
        if (!isPending(st) || got.length >= limit) continue;
        // claim the whole fork group together so one conversation = one Notion row
        const members = (e.group || [e.id]).map((id) => byId.get(id)).filter((m) => m && m.id !== a.exclude);
        const groupPrev = members.map((m) => state.sessions[m.id]).find((p) => p && p.url) || null;
        for (const m of members) {
          taken.add(m.id);
          const st2 = statusOf(m, state, now, { includeActive: true });
          state.claims[m.id] = { by: String(a.by), at: now };
          got.push({ e: m, st: st2, prev: state.sessions[m.id]?.url ? state.sessions[m.id] : groupPrev });
        }
      }
      writeJSON(F.state, state);
      return { got, skipped };
    });
    if (skipped) console.log(`(auto-skipped ${skipped} trivial sessions: /usage-only, empty, automated probes)`);
    if (!got.length) return console.log('nothing to sync');
    for (const { e, st, prev } of got) {
      const r = indexRow(e, st);
      const extra = prev && prev.url ? `  previously → ${prev.topic || '?'} ${prev.url}` : '';
      const fork = r.forkOf ? `  fork-of:${r.forkOf.slice(0, 8)}` : (r.group.length > 1 ? `  fork-group-primary(${r.group.length})` : '');
      console.log(`${r.id}  ${r.when}  ${st}  [${r.project}]  ${r.prompts}p ${r.activeMin}m${fork}  ${r.title ? `«${r.title}» ` : ''}${oneLine(r.first, 140)}${extra}`);
    }
    console.log(`${got.length} claimed for ${a.by}`);
  },

  // mark <id>... --status synced|skipped [--topic T] [--url U] [--reason R]
  // mark --json <file>   with [{ "id": "...", "status": "synced", "topic": "...", "url": "<session row url>" }, ...]
  mark(a) {
    const entries = allSummaries();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const jobs = a.json
      ? JSON.parse(fs.readFileSync(String(a.json), 'utf8'))
      : a._.map((id) => ({ id, status: a.status, topic: a.topic, url: a.url, reason: a.reason }));
    const picked = []; // [entry, job]
    for (const job of jobs) {
      const status = job.status || 'synced';
      if (!['synced', 'skipped'].includes(status)) throw new Error(`status must be synced or skipped (got ${status})`);
      for (const e of resolveIds(entries, [job.id])) {
        for (const id of e.group || [e.id]) {
          const m = byId.get(id);
          if (m && !picked.some(([x]) => x === m)) picked.push([m, { ...job, status }]);
        }
      }
    }
    if (!picked.length) throw new Error('no sessions to mark');
    withLock(() => {
      const state = loadState();
      for (const [e, job] of picked) {
        const prev = state.sessions[e.id] || {};
        state.sessions[e.id] = {
          ...prev, status: job.status, syncedAt: new Date().toISOString(), size: e.size, mtimeMs: e.mtimeMs,
          humanTurns: e.summary ? e.summary.humanTurns : prev.humanTurns ?? 0,
          ...(job.topic ? { topic: String(job.topic) } : {}), ...(job.url ? { url: String(job.url) } : {}),
          ...(job.reason ? { reason: String(job.reason) } : {}),
        };
        delete state.claims[e.id];
      }
      state.lastSyncAt = new Date().toISOString();
      writeJSON(F.state, state);
    });
    console.log(`marked ${picked.length} session(s)${picked.length > jobs.length ? ' (fork-group members included)' : ''}`);
  },

  release(a) {
    if (!a.by) throw new Error('release needs --by');
    const n = withLock(() => {
      const state = loadState();
      let k = 0;
      for (const [id, c] of Object.entries(state.claims)) if (c.by === String(a.by)) { delete state.claims[id]; k++; }
      writeJSON(F.state, state);
      return k;
    });
    console.log(`released ${n}`);
  },

  current() {
    const e = scanSessions().sort((x, y) => y.mtimeMs - x.mtimeMs)[0];
    console.log(e ? e.id : '');
  },

  config(a) {
    const cfg = readJSON(F.config, {});
    if (!a._.length) return console.log(JSON.stringify(cfg, null, 1));
    for (const kv of a._) {
      const i = kv.indexOf('=');
      if (i < 1) throw new Error(`expected key=value, got "${kv}"`);
      cfg[kv.slice(0, i)] = kv.slice(i + 1);
    }
    writeJSON(F.config, cfg);
    console.log(JSON.stringify(cfg, null, 1));
  },

  async hook() {
    if (process.env.NOTION_BRAIN_DISABLE) return;
    let input = {};
    try { input = JSON.parse((await readStdin()) || '{}'); } catch {}
    const sid = input.session_id || '';
    const cfg = readJSON(F.config, {});
    if (!cfg.hubUrl) return;
    const state = loadState();
    if (sid && state.notified.includes(sid)) return;
    const now = Date.now();
    const cache = loadCache();
    let pending = 0; let oldest = 0;
    for (const e of scanSessions()) {
      if (e.id === sid) continue;
      const st = state.sessions[e.id];
      if (st && !(e.size > (st.size || 0))) continue; // any growth; statusOf decides by new prompts
      const claim = state.claims[e.id];
      if (claim && now - claim.at < CLAIM_TTL_MS) continue;
      e.summary = cachedSummary(cache, e, { maxBytes: QUICK_PARSE_MAX });
      const status = statusOf(e, state, now);
      if (!isPending(status)) continue;
      pending++;
      const t = e.summary?.start || e.mtimeMs;
      if (!oldest || t < oldest) oldest = t;
    }
    try { saveCache(cache); } catch {}
    try {
      withLock(() => {
        const s2 = loadState();
        if (sid && !s2.notified.includes(sid)) s2.notified = [...s2.notified, sid].slice(-300);
        writeJSON(F.state, s2);
      }, { waitMs: 1500 });
    } catch {}
    if (!pending) return;
    const ctx = `notion-brain: ${pending} earlier Claude session${pending > 1 ? 's are' : ' is'} not yet in the user's Notion brain (oldest from ${fmtLocal(oldest).slice(0, 10)}). The user asked for every session to be synced to Notion automatically. Handle the user's request fully first. Then, as the LAST step of this turn, invoke the notion-brain skill (Skill tool, skill "notion-brain", args "sync --exclude ${sid || 'none'}") and follow it. Keep it quiet: no questions, and end your reply with one short line saying what was synced. Skip it this turn if Notion tools are unavailable or the user asked not to sync.`;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx } }));
  },

  help() {
    const src = fs.readFileSync(new URL(import.meta.url), 'utf8');
    console.log(src.slice(src.indexOf('/**'), src.indexOf('*/') + 2));
  },
};

const [cmd = 'help', ...rest] = process.argv.slice(2);
const fn = cmds[cmd];
if (!fn) { console.error(`unknown command "${cmd}"`); cmds.help(); process.exit(2); }
try {
  await fn(parseArgs(rest));
} catch (err) {
  if (cmd === 'hook') process.exit(0); // never block a prompt
  console.error(`error: ${err.message}`);
  process.exit(1);
}
