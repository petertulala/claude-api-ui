#!/usr/bin/env node
// claude-api-ui: a small local web UI over `claude -p` (stream-json), billed to an API key.
//
// Runs each prompt as `claude -p --output-format stream-json --verbose
// --include-partial-messages --input-format stream-json [--resume <id>] ...`, writes the
// prompt to stdin as a user message (more can follow mid-turn: steering), and streams the
// events to a browser page over Server-Sent Events. Node.js standard library only.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");

const PKG = require("./package.json");
const INDEX_HTML = path.join(__dirname, "index.html");
const HOME = os.homedir();
const KEY_FILE = path.join(HOME, ".config", "claude-api-ui", "api_key");
const PROJECTS_DIR = path.join(HOME, ".claude", "projects");
// Where the Claude desktop app keeps Cowork data (spaces, their memory); read-only for us.
const COWORK_DIR = path.join(HOME, "Library", "Application Support", "Claude", "local-agent-mode-sessions");
const SETTINGS_FILE = path.join(HOME, ".claude", "settings.json");
const CLAUDE_JSON = path.join(process.env.CLAUDE_CONFIG_DIR || HOME, ".claude.json");
const CLAUDE_BIN = process.env.CLAUDE_BIN || which("claude") || "claude";

const TOKEN = crypto.randomBytes(24).toString("base64url");
const RUNS = new Map(); // run id -> Run

// Key sources that mean "billed to the API key", as reported by the init event.
const API_KEY_SOURCES = new Set(["ANTHROPIC_API_KEY", "apiKeyHelper"]);
// Name of claude's built-in Claude in Chrome MCP server, as listed in the init event.
const CHROME_MCP = "claude-in-chrome";
const BRAVE_BIN = process.platform === "darwin"
  ? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
  : process.platform === "win32" ? "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"
  : "/usr/bin/brave-browser";

// ---------- helpers ---------------------------------------------------------

function which(cmd) {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

// Cost claude has saved for a session: the last "cost-state" record (totalCostUSD) in the
// session's file. Resuming a session restores that total, so result.total_cost_usd of a resumed
// run is the whole session's cost so far, not this run's. Read it before spawning, to subtract.
// Only the end of the file is read; the record follows every run.
function savedSessionCost(cwd, sid) {
  const f = sid && sessionFile(cwd, sid);
  if (!f) return 0;
  const size = fs.statSync(f).size;
  for (const bytes of [2 * 1024 * 1024, size]) {
    const fd = fs.openSync(f, "r");
    let text;
    try {
      const n = Math.min(bytes, size), buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      text = buf.toString("utf8");
    } finally { fs.closeSync(fd); }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"cost-state"')) continue;
      try {
        const o = JSON.parse(lines[i]);
        if (o.type === "cost-state" && typeof o.totalCostUSD === "number") return o.totalCostUSD;
      } catch {}
    }
    if (bytes >= size) break;
  }
  return 0;
}

function claudeSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}

// Started from inside a Claude Code session (a terminal in Claude Code, the desktop app's Code
// tab, an agent's shell), the app inherits that session's own variables: its organization and
// account (CLAUDE_CODE_ORGANIZATION_UUID, ...), its session and messaging sockets, and the host's
// ANTHROPIC_BASE_URL. Passed on, they make `claude -p` bill that session's organization instead of
// the API key's, which fails with a misleading "Credit balance is too low" even though the key has
// credit. Inside such a session, drop every CLAUDE* and ANTHROPIC_* variable except the API key;
// claude still applies the `env` of ~/.claude/settings.json itself.
const IN_HOST_SESSION = !!(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
function baseEnv() {
  const env = { ...process.env };
  if (!IN_HOST_SESSION) return env;
  for (const k of Object.keys(env))
    if ((k.startsWith("CLAUDE") || k.startsWith("ANTHROPIC_")) && k !== "ANTHROPIC_API_KEY") delete env[k];
  return env;
}

// Environment for the child plus where the key came from: ANTHROPIC_API_KEY from the
// environment, else `env` in ~/.claude/settings.json (claude applies that itself too), else
// KEY_FILE. An `apiKeyHelper` in the settings also counts. Returns [env, source or null].
function apiKeyEnv() {
  const env = baseEnv();
  if (env.ANTHROPIC_API_KEY) return [env, "env"];
  const s = claudeSettings();
  const sEnv = s.env && typeof s.env === "object" ? s.env : {};
  let key = String(sEnv.ANTHROPIC_API_KEY || "").trim();
  if (key) { env.ANTHROPIC_API_KEY = key; return [env, "settings.json"]; }
  if (isFile(KEY_FILE)) {
    key = fs.readFileSync(KEY_FILE, "utf8").trim();
    if (key) { env.ANTHROPIC_API_KEY = key; return [env, "file"]; }
  }
  if (s.apiKeyHelper) return [env, "apiKeyHelper"];
  return [env, null];
}

// POSIX-shell-like word splitting for the "extra args" field (quotes and backslashes).
function shellSplit(s) {
  const out = [];
  let cur = "", inWord = false, q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (/\s/.test(c)) { if (inWord) { out.push(cur); cur = ""; inWord = false; } continue; }
    inWord = true;
    if (c === "'" || c === '"') q = c;
    else if (c === "\\") { if (i + 1 < s.length) cur += s[++i]; }
    else cur += c;
  }
  if (q) throw new Error("no closing quotation");
  if (inWord) out.push(cur);
  return out;
}

function buildArgv(o) {
  const argv = [CLAUDE_BIN, "-p", "--output-format", "stream-json", "--verbose"];
  if (o.partial ?? true) argv.push("--include-partial-messages");
  // Messages, not plain text: they can carry images, and stdin can stay open for steering.
  argv.push("--input-format", "stream-json");
  if (o.session_id) {
    argv.push("--resume", String(o.session_id));
    if (o.fork) argv.push("--fork-session");
  } else if (o.continue) argv.push("--continue");
  // A new session gets its id from us, so the browser server can belong to it from the start.
  else if (o.new_session_id) argv.push("--session-id", o.new_session_id);
  if (o.model) argv.push("--model", String(o.model));
  if (o.effort) argv.push("--effort", String(o.effort));
  if (o.permission_mode) argv.push("--permission-mode", String(o.permission_mode));
  // Approvals and questions (AskUserQuestion, plan approval) come to the app as can_use_tool
  // control requests, answered in the chat, as in the Claude app; without this -p denies them.
  argv.push("--permission-prompt-tool", "stdio");
  // Browser tools. -p can't answer permission prompts, so the chosen browser's MCP tools are
  // pre-allowed (server-level rule = every tool of that server).
  const allow = [];
  const browser = String(o.browser || "");
  if (browser === "chrome") {
    argv.push("--chrome"); // the Claude in Chrome extension, driving your own Chrome window
    allow.push("mcp__" + CHROME_MCP);
  } else if (browser.startsWith("playwright")) {
    // A shared Playwright MCP server that the app keeps running (see ensurePlaywright), so the
    // browser connection survives from one prompt to the next. o.playwright_url is set by the
    // /api/run handler once that server is up.
    argv.push("--mcp-config", JSON.stringify({ mcpServers: { playwright: { type: "http", url: o.playwright_url } } }));
    allow.push("mcp__playwright");
  }
  // With an API key, claude.ai connectors can't load anyway, and claude says so on every run
  // ("claude.ai connectors are disabled because ANTHROPIC_API_KEY ..."). Turn them off for these
  // runs only, which also removes that notice. Without a key they stay as configured.
  if (o.api_key_source) argv.push("--settings", JSON.stringify({ disableClaudeAiConnectors: true }));
  const tools = [String(o.allowed_tools || "").trim(), ...allow].filter(Boolean).join(" ");
  if (tools) argv.push("--allowedTools", tools);
  if (o.max_budget) argv.push("--max-budget-usd", String(o.max_budget));
  const extra = String(o.extra_args || "").trim();
  if (extra) argv.push(...shellSplit(extra));
  return argv;
}

function normCwd(cwd) {
  cwd = String(cwd || "").trim();
  if (!cwd) return "";
  if (cwd === "~" || cwd.startsWith("~/")) cwd = path.join(HOME, cwd.slice(1));
  cwd = path.resolve(cwd);
  // claude files sessions under the real path (macOS: /tmp is /private/tmp), so resolve links too.
  try { return fs.realpathSync(cwd); } catch { return cwd; }
}

// Claude Code stores sessions in ~/.claude/projects/<cwd with non-alphanumerics replaced by ->.
function projectDir(cwd) { return path.join(PROJECTS_DIR, normCwd(cwd).replace(/[^A-Za-z0-9]/g, "-")); }

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.filter(b => b && typeof b === "object" && b.type === "text").map(b => b.text || "").join(" ");
  return "";
}

function* jsonLines(text) {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch {}
  }
}

const isMainThread = o => !o.isSidechain && !o.isMeta;

// Reads only the head of each file: enough to find the first prompt, cheap for large sessions.
function readHead(file, bytes = 512 * 1024) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally { fs.closeSync(fd); }
}

function listSessions(cwd, limit = 40) {
  const d = projectDir(cwd);
  if (!isDir(d)) return [];
  const files = fs.readdirSync(d).filter(f => f.endsWith(".jsonl")).map(f => {
    const p = path.join(d, f);
    try { return { p, id: f.slice(0, -6), mtime: fs.statSync(p).mtimeMs / 1000 }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  const out = [];
  for (const f of files) {
    let title = "";
    try {
      for (const o of jsonLines(readHead(f.p))) {
        if (o.type === "user" && isMainThread(o)) {
          const t = textOf((o.message || {}).content).trim();
          if (t && !t.startsWith("<")) { title = t; break; }
        }
      }
    } catch { continue; }
    out.push({ id: f.id, mtime: f.mtime, title: storedTitle(f.p) || title.slice(0, 120), prompt: title.slice(0, 200),
               agents: subagentCount(f.p) });
  }
  return out;
}

// First prompt (title) and starting directory of a session, from the head of its file.
function sessionMeta(file) {
  let title = "", cwd = "";
  for (const o of jsonLines(readHead(file))) {
    if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
    if (!title && o.type === "user" && isMainThread(o)) {
      const t = textOf((o.message || {}).content).trim();
      if (t && !t.startsWith("<")) title = t;
    }
    if (title && cwd) break;
  }
  return { title: title.slice(0, 120), cwd };
}

// Reads the last `bytes` of a file.
function readTail(file, bytes) {
  const size = fs.statSync(file).size, n = Math.min(bytes, size);
  const fd = fs.openSync(file, "r");
  try { const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, size - n); return buf.toString("utf8"); }
  finally { fs.closeSync(fd); }
}

// A session's title, as the Claude app shows it: a rename (the app's custom-title.json next to
// the session file, or a "custom-title" record), else the title claude generated ("ai-title"
// record; claude writes it again at the end of each run, so the file's tail has it).
function storedTitle(file) {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(file.slice(0, -6), "custom-title.json"), "utf8")).customTitle;
    if (typeof t === "string" && t.trim()) return t.trim();
  } catch {}
  let custom = "", ai = "";
  try {
    for (const line of readTail(file, 256 * 1024).split("\n")) {
      if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
      try {
        const o = JSON.parse(line);
        if (o.type === "custom-title" && typeof o.customTitle === "string") custom = o.customTitle.trim();
        if (o.type === "ai-title" && typeof o.aiTitle === "string") ai = o.aiTitle.trim();
      } catch {}
    }
  } catch {}
  return custom || ai;
}

// Sub-sessions: the subagents a session started (Agent tool), stored in <session>/subagents/
// as agent-<id>.jsonl plus agent-<id>.meta.json (description, type, whether it finished).
function subagentDir(cwd, sid) {
  const f = sessionFile(cwd, sid);
  return f ? path.join(f.slice(0, -6), "subagents") : null;
}
function subagentCount(file) {
  try { return fs.readdirSync(path.join(file.slice(0, -6), "subagents")).filter(f => /^agent-[\w-]+\.jsonl$/.test(f)).length; }
  catch { return 0; }
}
function listSubagents(cwd, sid) {
  const dir = subagentDir(cwd, sid);
  let names;
  try { names = fs.readdirSync(dir).filter(f => /^agent-[\w-]+\.jsonl$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of names) {
    const id = f.slice(6, -6), p = path.join(dir, f);
    let meta = {}, st;
    try { st = fs.statSync(p); } catch { continue; }
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${id}.meta.json`), "utf8")) || {}; } catch {}
    let description = typeof meta.description === "string" ? meta.description : "";
    let created = st.birthtimeMs || st.mtimeMs;
    if (!description) {
      try {
        for (const o of jsonLines(readHead(p, 64 * 1024))) {
          if (o.type === "user") { description = textOf((o.message || {}).content).trim().slice(0, 120); break; }
        }
      } catch {}
    }
    out.push({ id, description, agentType: meta.agentType || "", background: meta.requestShape === "background",
               finished: meta.finished ?? null, depth: meta.spawnDepth || 1, created, mtime: st.mtimeMs / 1000 });
  }
  return out.sort((a, b) => a.created - b.created);
}
function subagentHistory(cwd, sid, agent) {
  const dir = subagentDir(cwd, sid);
  if (!dir || !/^[\w-]{1,64}$/.test(agent || "")) return [];
  let text;
  try { text = fs.readFileSync(path.join(dir, `agent-${agent}.jsonl`), "utf8"); } catch { return []; }
  const out = [];
  for (const o of jsonLines(text))
    if ((o.type === "user" || o.type === "assistant") && !o.isMeta) out.push({ type: o.type, message: o.message || {} });
  return out;
}

// Recent sessions from every directory except `exclude`, newest first, plus the recently used
// directories. A session is listed only if its directory still exists and maps back to the
// project folder it is stored in, so that resuming it from that directory works.
// ---------- Cowork spaces (Claude desktop app) ----------
// Cowork runs on the claude.ai subscription and keeps its conversations online, so they can't be
// shown or continued here. What the app keeps locally is used instead: each space's name, its
// folders and its memory notes (same format as Claude Code's memory: MEMORY.md + notes).
// Work in a space's folder then runs in Claude Code on the API key, with that memory imported.
function coworkSpaces() {
  const out = [];
  let accounts;
  try { accounts = fs.readdirSync(COWORK_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const a of accounts) {
    let orgs;
    try { orgs = fs.readdirSync(path.join(COWORK_DIR, a.name), { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; }
    for (const o of orgs) {
      const base = path.join(COWORK_DIR, a.name, o.name);
      let spaces, conversations = new Map();
      try { spaces = JSON.parse(fs.readFileSync(path.join(base, "spaces.json"), "utf8")).spaces || []; } catch { continue; }
      try {
        for (const e of JSON.parse(fs.readFileSync(path.join(base, "remote-session-spaces.json"), "utf8")).entries || [])
          if (e && e.spaceId) conversations.set(e.spaceId, (conversations.get(e.spaceId) || 0) + 1);
      } catch {}
      for (const sp of spaces) {
        if (!sp || !sp.id) continue;
        const folders = (sp.folders || []).map(f => normCwd(typeof f === "string" ? f : f && f.path)).filter(isDir);
        const memoryDir = path.join(base, "spaces", sp.id, "memory");
        let memoryNotes = 0;
        try { memoryNotes = fs.readdirSync(memoryDir).filter(f => f.endsWith(".md") && f !== "MEMORY.md").length; } catch {}
        out.push({ id: sp.id, name: String(sp.name || ""), folders, memoryDir, memoryNotes, conversations: conversations.get(sp.id) || 0 });
      }
    }
  }
  return out;
}

// Claude Code's own memory folder for a working directory (loaded at the start of each session).
const claudeMemoryDir = cwd => path.join(projectDir(cwd), "memory");

// Copies a space's memory into Claude Code's memory for `folder`. Notes are copied when missing
// or newer in Cowork; MEMORY.md (the index) is merged line by line, so entries Claude Code
// added itself are kept.
function importSpaceMemory(space, folder) {
  const dest = claudeMemoryDir(folder);
  let files;
  try { files = fs.readdirSync(space.memoryDir).filter(f => f.endsWith(".md")); } catch { return { copied: 0, updated: 0 }; }
  fs.mkdirSync(dest, { recursive: true });
  let copied = 0, updated = 0;
  for (const f of files) {
    const src = path.join(space.memoryDir, f), dst = path.join(dest, f);
    const exists = isFile(dst);
    if (f === "MEMORY.md" && exists) {
      const have = fs.readFileSync(dst, "utf8");
      const haveLines = new Set(have.split("\n").map(l => l.trim()));
      const add = fs.readFileSync(src, "utf8").split("\n").filter(l => l.trim().startsWith("- ") && !haveLines.has(l.trim()));
      if (add.length) { fs.writeFileSync(dst, have.replace(/\n*$/, "\n") + add.join("\n") + "\n"); updated++; }
      continue;
    }
    if (!exists) { fs.copyFileSync(src, dst); copied++; }
    else if (fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs + 1000) { fs.copyFileSync(src, dst); updated++; }
  }
  return { copied, updated, dest };
}

// First run in a space's folder: bring the space's memory along if Claude Code has none there yet.
function autoImportSpaceMemory(cwd) {
  const space = coworkSpaces().find(sp => sp.folders.includes(cwd));
  if (!space || !space.memoryNotes) return;
  let mine = [];
  try { mine = fs.readdirSync(claudeMemoryDir(cwd)).filter(f => f.endsWith(".md")); } catch {}
  if (mine.length) return;
  try { importSpaceMemory(space, cwd); } catch (e) { console.log(`  Cowork memory import failed: ${e.message}`); }
}

function listAllSessions(exclude, limit = 30) {
  const skip = exclude ? projectDir(exclude) : null;
  let files = [];
  let dirs;
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); }
  catch { return { sessions: [], folders: [] }; }
  for (const d of dirs) {
    const dir = path.join(PROJECTS_DIR, d.name);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith(".jsonl")) continue;
      const p = path.join(dir, f);
      try { files.push({ p, dir, id: f.slice(0, -6), mtime: fs.statSync(p).mtimeMs / 1000 }); } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const sessions = [], folders = [], seenFolder = new Set(), badDir = new Set();
  const doneDir = new Set(); // folder already known (or gone): only needed again for sessions
  for (const f of files) {
    if (sessions.length >= limit && folders.length >= 20) break;
    if (badDir.has(f.dir) || (sessions.length >= limit && doneDir.has(f.dir))) continue;
    let meta;
    try { meta = sessionMeta(f.p); } catch { continue; }
    if (!meta.cwd) continue;
    const cwd = normCwd(meta.cwd);
    if (projectDir(cwd) !== f.dir) continue;
    if (!isDir(cwd)) { badDir.add(f.dir); continue; } // directory deleted: skip all its sessions
    doneDir.add(f.dir);
    if (!seenFolder.has(cwd) && folders.length < 20) { seenFolder.add(cwd); folders.push(cwd); }
    if (f.dir !== skip && sessions.length < limit)
      sessions.push({ id: f.id, mtime: f.mtime, title: storedTitle(f.p) || meta.title, prompt: meta.title, cwd,
                      agents: subagentCount(f.p) });
  }
  return { sessions, folders };
}

function sessionFile(cwd, sid) {
  if (!/^[0-9a-fA-F-]{8,64}$/.test(sid || "")) return null;
  const f = path.join(projectDir(cwd), `${sid}.jsonl`);
  return isFile(f) ? f : null;
}

// `before` (ms): only what was written before then, e.g. before a run that is still going, whose
// own events the page replays instead.
function sessionHistory(cwd, sid, before) {
  const f = sessionFile(cwd, sid);
  if (!f) return [];
  const out = [];
  for (const o of jsonLines(fs.readFileSync(f, "utf8")))
    if ((o.type === "user" || o.type === "assistant") && isMainThread(o) &&
        !(before && o.timestamp && Date.parse(o.timestamp) >= before))
      out.push({ type: o.type, message: o.message || {} });
  return out;
}

// ---------- runs ------------------------------------------------------------

// ---------- Playwright MCP servers ----------
// Long-running `@playwright/mcp --port` servers, started on first use. claude runs connect to
// them over HTTP, so the browser (and, in extension mode, the extension's connection to your own
// browser) stays open between prompts instead of being restarted with every `claude -p`.
//
// Your own browser (extension modes): one server per chat session, pinned to the chosen browser
// profile. Sessions running at the same time then don't drive each other's tabs (one shared
// server has one "current tab" for all of them), and each session's tabs form their own tab
// group, titled after the session. A session's server stops after PW_IDLE_MS without prompts;
// its tabs stay open (the group turns grey) and the next prompt takes them back
// (--resume-session). The separate-browser modes keep one server each: they launch a browser
// on a fixed profile folder, which two servers can't share.
const PLAYWRIGHT = new Map(); // key -> entry (see ensurePlaywright)
const PW_IDLE_MS = 30 * 60 * 1000;
const PW_EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"; // "Playwright Extension"
const PW_CRX_ID = "jambeljnbnfbkcpnoiaedcabbgmnnlcd";       // "Playwright CRX", a recorder: not it
const PW_GROUP_COLORS = ["blue", "green", "purple", "orange", "pink", "cyan", "yellow", "red"];
const PW_TOKENS_FILE = path.join(HOME, ".config", "claude-api-ui", "extension-tokens.json");

// Browser user-data folders, where each profile is a subfolder ("Default", "Profile 2", ...).
function browserDataDir(kind) {
  const local = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
  const dirs = {
    chrome: { darwin: [HOME, "Library", "Application Support", "Google", "Chrome"],
              win32: [local, "Google", "Chrome", "User Data"], linux: [HOME, ".config", "google-chrome"] },
    brave: { darwin: [HOME, "Library", "Application Support", "BraveSoftware", "Brave-Browser"],
             win32: [local, "BraveSoftware", "Brave-Browser", "User Data"], linux: [HOME, ".config", "BraveSoftware", "Brave-Browser"] },
  }[kind];
  const parts = dirs && (dirs[process.platform] || dirs.linux);
  return parts ? path.join(...parts) : null;
}
const extensionBrowser = browser =>
  browser === "playwright-extension" ? "chrome" : browser === "playwright-extension-brave" ? "brave" : null;

// The browser's profiles, from its "Local State" file: folder, display name, and whether the
// Playwright Extension is installed there. Null if the browser's data can't be read.
function browserProfiles(kind) {
  const base = browserDataDir(kind);
  if (!base) return null;
  let cache, last;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(base, "Local State"), "utf8")).profile || {};
    cache = p.info_cache || {}; last = p.last_used;
  } catch { return null; }
  return Object.entries(cache).map(([dir, v]) => ({
    dir, name: String((v && v.name) || dir), account: String((v && v.user_name) || ""),
    extension: isDir(path.join(base, dir, "Extensions", PW_EXTENSION_ID)),
    crx: isDir(path.join(base, dir, "Extensions", PW_CRX_ID)),
    last: dir === last,
  })).sort((a, b) => (a.dir === "Default" ? -1 : b.dir === "Default" ? 1 : a.dir.localeCompare(b.dir, undefined, { numeric: true })));
}

// The extension's token differs per profile (each install makes its own). PW_TOKENS_FILE can map
// "<chrome|brave>/<profile folder>" to that profile's token; otherwise the one
// PLAYWRIGHT_MCP_EXTENSION_TOKEN (from the environment or ~/.claude/settings.json) is used.
function extensionToken(kind, profile, sEnv) {
  try {
    const t = JSON.parse(fs.readFileSync(PW_TOKENS_FILE, "utf8"))[`${kind}/${profile}`];
    if (typeof t === "string" && t.trim()) return t.trim();
  } catch {}
  return sEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN || process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || "";
}

// Checks the chosen profile before starting anything, so a missing or wrong extension is a clear
// message instead of "extension did not connect within 30s". Returns an error text or null.
function checkProfile(kind, profile) {
  const list = browserProfiles(kind);
  if (!list) return null; // can't read the browser's data (e.g. no Full Disk Access): let Playwright try
  const label = kind === "brave" ? "Brave" : "Chrome";
  const p = list.find(x => x.dir === profile);
  if (!p) return `${label} has no profile folder "${profile}". Pick one under Settings → Profile.`;
  if (p.extension) return null;
  return `The Playwright Extension is not installed in the ${label} profile "${p.name}" (${p.dir}). ` +
    (p.crx ? "That profile has \"Playwright CRX\", a different extension (a recorder). " : "") +
    `Install "Playwright Extension" in that profile: https://chromewebstore.google.com/detail/playwright-extension/${PW_EXTENSION_ID}`;
}

// Extra environment for the server: the `env` of ~/.claude/settings.json (where
// PLAYWRIGHT_MCP_EXTENSION_TOKEN lives; claude applied it when claude started Playwright itself),
// without Anthropic credentials, which Playwright doesn't need.
function settingsEnv() {
  const e = claudeSettings().env;
  const out = {};
  if (e && typeof e === "object")
    for (const [k, v] of Object.entries(e)) if (typeof v === "string" && !k.startsWith("ANTHROPIC_")) out[k] = v;
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

function waitForPort(port, timeoutMs, alive) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (!alive()) return reject(new Error("the server exited"));
      const sock = net.connect(port, "127.0.0.1");
      sock.once("connect", () => { sock.destroy(); resolve(); });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`no answer on port ${port} after ${timeoutMs / 1000}s`));
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

// The running server for a Browser option (and, with the extension, a profile and a chat
// session), started if needed. Returns the entry; its MCP URL is entry.url.
//   o.browser   Browser option; o.profile  profile folder (extension modes)
//   o.session   chat session id; o.cwd     working directory (for the tab group's title)
async function ensurePlaywright(o) {
  const browser = o.browser, kind = extensionBrowser(browser);
  const profile = kind ? (o.profile || "Default") : "";
  const key = kind ? `${browser}|${profile}|${o.session}` : browser;
  const cur = PLAYWRIGHT.get(key);
  if (cur && cur.proc.exitCode === null && cur.proc.signalCode === null) {
    await cur.ready;
    cur.lastUsed = Date.now();
    return cur;
  }
  const port = await freePort();
  const args = ["-y", "@playwright/mcp@latest", "--port", String(port), "--host", "127.0.0.1", "--shared-browser-context"];
  if (browser === "playwright-headless") args.push("--headless");
  const sEnv = settingsEnv();
  const env = { ...baseEnv(), ...sEnv };
  let label = browser;
  if (kind) {
    // Your own browser, in the chosen profile: Playwright opens its connect page (and the tabs)
    // there, instead of in whichever profile it finds first.
    args.push("--extension", "--profile-dir-name", profile);
    const data = browserDataDir(kind);
    if (data) args.push("--user-data-dir", data);
    // Other Chromium browsers: point Playwright at the browser's binary, so it looks for the
    // extension in that browser instead of Google Chrome.
    if (kind === "brave") args.push("--executable-path", BRAVE_BIN);
    // The session's own tab group: titled after the folder and session, a colour per session.
    const sid = String(o.session || "");
    const title = `${path.basename(o.cwd || "") || "Claude"} · ${sid.slice(0, 8)}`;
    const color = PW_GROUP_COLORS[parseInt(sid.replace(/[^0-9a-f]/gi, "").slice(0, 6) || "0", 16) % PW_GROUP_COLORS.length];
    args.push("--session-name", title, "--session-color", color);
    // With a token the extension connects without asking, and the server can take back this
    // session's tabs from an earlier server (the grey group with the same title).
    const token = extensionToken(kind, profile, sEnv);
    if (token) { env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token; args.push("--resume-session"); }
    label = `${kind} "${profile}", ${title}`;
  }
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const proc = spawn(npx, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const entry = { key, browser, label, port, proc, url: `http://127.0.0.1:${port}/mcp`, log: [],
                  anchor: null, anchoring: null, runs: new Set(), lastUsed: Date.now(), stopping: false };
  const keep = line => { if (line) { entry.log.push(line); if (entry.log.length > 30) entry.log.shift(); } };
  readline.createInterface({ input: proc.stdout }).on("line", keep);
  readline.createInterface({ input: proc.stderr }).on("line", keep);
  proc.on("error", e => keep(`cannot run ${npx}: ${e.message}`));
  proc.on("exit", (code, signal) => {
    if (PLAYWRIGHT.get(key) === entry) PLAYWRIGHT.delete(key);
    if (entry.stopping) return;
    console.log(`  Playwright MCP (${label}) exited (${signal || code}). ${entry.log.slice(-3).join(" | ")}`);
    // claude doesn't reconnect to an MCP server within a run, so say what happened instead of
    // letting every later browser call fail with "MCP server is not connected".
    for (const run of entry.runs)
      if (!run.done) run.push("stderr", "[gui] The Playwright server stopped" +
        (entry.log.length ? ` (${entry.log.slice(-2).join(" | ").slice(0, 300)})` : "") +
        ". Browser tools fail for the rest of this prompt; the next prompt starts a new server.");
  });
  const alive = () => proc.exitCode === null && proc.signalCode === null && !!proc.pid;
  entry.ready = waitForPort(port, 120000, alive).catch(e => {
    entry.stopping = true;
    killGroup(proc, "SIGTERM");
    if (PLAYWRIGHT.get(key) === entry) PLAYWRIGHT.delete(key);
    throw new Error(`Playwright MCP did not start (${e.message}). ${entry.log.slice(-5).join(" | ")}`);
  });
  PLAYWRIGHT.set(key, entry);
  console.log(`  Playwright MCP (${label}) starting on port ${port}`);
  await entry.ready;
  return entry;
}

// Stops per-session servers that no run has used for PW_IDLE_MS. Their tabs stay open.
function reapIdlePlaywright() {
  const now = Date.now();
  for (const e of PLAYWRIGHT.values())
    if (extensionBrowser(e.browser) && !e.runs.size && now - e.lastUsed > PW_IDLE_MS) {
      console.log(`  Playwright MCP (${e.label}): idle for ${Math.round(PW_IDLE_MS / 60000)} min, stopping (its tabs stay open)`);
      stopPlaywrightEntry(e);
    }
}

function stopPlaywrightEntry(e) {
  e.stopping = true;
  if (e.anchorStream) e.anchorStream.destroy();
  if (PLAYWRIGHT.get(e.key) === e) PLAYWRIGHT.delete(e.key);
  killGroup(e.proc, "SIGTERM");
}

// ---- the app's own, permanent client of the shared server ----
// Playwright MCP closes the browser (and the extension's connection to yours) when its last
// client disconnects, which is every time a `claude -p` run ends. So the app stays connected as
// an idle client of its own for as long as the server runs: an MCP session over Streamable
// HTTP, opened with one harmless call (list tabs) so the shared browser connection is created
// with the app as a member. claude runs join and leave it; it closes only when the app quits.

// One JSON-RPC message to the server. Resolves with the session id and, for requests, the
// response (sent as plain JSON or as an SSE event).
function mcpPost(port, session, msg) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(msg));
    const headers = { "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
                      "Content-Length": body.length };
    if (session) headers["mcp-session-id"] = session;
    const req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers }, res => {
      const sid = res.headers["mcp-session-id"] || session;
      if (msg.id === undefined) { res.resume(); return resolve({ sid }); }
      res.setEncoding("utf8");
      let buf = "", done = false;
      const finish = result => { if (!done) { done = true; resolve({ sid, result }); res.destroy(); } };
      res.on("data", chunk => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          try { const o = JSON.parse(line.slice(5)); if (o.id === msg.id) return finish(o); } catch {}
        }
      });
      res.on("end", () => { let o = null; try { o = JSON.parse(buf); } catch {} finish(o); });
    });
    req.on("error", reject);
    req.setTimeout(180000, () => req.destroy(new Error("no response from Playwright MCP")));
    req.end(body);
  });
}

async function anchorPlaywright(entry) {
  const init = await mcpPost(entry.port, null, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-api-ui", version: PKG.version } },
  });
  if (!init.sid || !init.result || init.result.error) throw new Error("initialize failed");
  await mcpPost(entry.port, init.sid, { jsonrpc: "2.0", method: "notifications/initialized" });
  // Open the session's server-to-client stream, as MCP clients do. The server pings on it every
  // few seconds and ends the session if a ping goes unanswered, so answer each one.
  const sid = init.sid;
  const stream = http.request({ host: "127.0.0.1", port: entry.port, path: "/mcp", method: "GET",
    headers: { Accept: "text/event-stream", "mcp-session-id": sid } }, res => {
    res.setEncoding("utf8");
    let buf = "";
    res.on("data", chunk => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        let o;
        try { o = JSON.parse(line.slice(5)); } catch { continue; }
        if (o.method === "ping" && o.id !== undefined)
          mcpPost(entry.port, sid, { jsonrpc: "2.0", id: o.id, result: {} }).catch(() => {});
      }
    });
    res.on("end", () => { if (entry.anchor === sid) entry.anchor = null; }); // reconnects on the next prompt
  });
  stream.on("error", () => { if (entry.anchor === sid) entry.anchor = null; });
  stream.end();
  entry.anchorStream = stream;
  const r = await mcpPost(entry.port, init.sid, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_tabs", arguments: { action: "list" } },
  });
  const res = r.result && r.result.result;
  if (!res || res.isError) {
    stream.destroy();
    const text = res && Array.isArray(res.content) ? res.content.map(c => c.text || "").join(" ") : JSON.stringify(r.result);
    throw new Error(String(text).slice(0, 300));
  }
  entry.anchor = init.sid;
  console.log(`  Playwright MCP (${entry.label}): browser connected, kept open between prompts`);
}

// Starts the app's client if it isn't connected yet. Not awaited: the run doesn't need it, and
// with the extension the connection can wait for you to approve it in the browser.
function keepPlaywrightConnected(entry) {
  if (entry.anchoring) return;
  entry.anchoring = (async () => {
    if (entry.anchor) {
      // Still connected? (The browser may have gone away, e.g. you quit it.)
      try {
        const r = await mcpPost(entry.port, entry.anchor, { jsonrpc: "2.0", id: 3, method: "tools/call",
          params: { name: "browser_tabs", arguments: { action: "list" } } });
        if (r.result && r.result.result && !r.result.result.isError) return;
      } catch {}
      if (entry.anchorStream) entry.anchorStream.destroy();
      entry.anchor = null;
    }
    await anchorPlaywright(entry);
  })().catch(e => {
    entry.log.push(`keep-alive client: ${e.message}`);
    console.log(`  Playwright MCP (${entry.label}): couldn't keep the browser connected: ${e.message}`);
  }).finally(() => { entry.anchoring = null; });
}

function killGroup(proc, sig) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") proc.kill(sig);
    else process.kill(-proc.pid, sig);
  } catch {}
}

function stopPlaywright() { for (const e of [...PLAYWRIGHT.values()]) stopPlaywrightEntry(e); }

// How long claude may sit idle with no background tasks before stdin is closed anyway, when a
// background task's end did not start a follow-up turn (normally one starts within ~100 ms).
const IDLE_CLOSE_GRACE_MS = 5000;

class Run {
  constructor(id, argv, cwd, prompt, env, requireApiKey, resumeId, browser, pw, titleFrom, opts, shown) {
    // Before spawn: the total claude will restore when resuming (see savedSessionCost).
    try { this.lastTotal = savedSessionCost(cwd, resumeId); } catch { this.lastTotal = 0; }
    this.id = id;
    this.resumeId = resumeId || null;
    this.events = []; // [kind, payload]
    this.listeners = new Set();
    this.done = false;
    this.stopped = false;
    this.requireApiKey = requireApiKey;
    this.browser = browser || "";
    // For the sessions panel's status dots (see sessionStatus).
    this.sessionId = resumeId || null;
    this.startedAt = Date.now();
    this.endedAt = null;
    this.exitCode = null;
    this.lastResult = null;
    this.cwd = cwd;
    this.opts = opts || {};     // the /api/run options, for a follow-up run (see the close handler)
    this.pending = new Map();   // request_id -> claude's can_use_tool request, waiting for you
    this.queued = [];           // messages that came after stdin closed: the next run's prompt
    this.pw = pw || null; // the Playwright server entry this run talks to, if any
    if (this.pw) this.pw.runs.add(this);
    // What claude reports about itself (see endInputIfDone): "running" / "idle" from
    // session_state_changed, and the background tasks still running (background_tasks_changed).
    this.claudeState = null;
    this.bgTasks = [];
    this.idleTimer = null;
    // detached: own process group, so Stop also kills the tools claude started.
    this.proc = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.proc.on("error", e => this.push("stderr", `[gui] cannot run ${argv[0]}: ${e.message}`));
    this.proc.stdin.on("error", () => {});
    // stdin stays open while claude has work, so the user can steer (POST /api/steer), also
    // while it waits for background tasks; it is closed once claude is idle with nothing left
    // running, after which claude finishes what it has read and exits.
    this.inputOpen = true;
    // The prompt as the chat shows it. Part of the run's events, so a page that opens the session
    // later (or another tab) replays the whole run, prompts included.
    if (shown) this.push("event", { type: "gui_prompt", text: shown.text, images: shown.images || [] });
    this.proc.stdin.write(prompt);
    // A session without a title gets one, as in the Claude app: claude generates it from the
    // first prompt and saves it in the session ("ai-title"); the answer is a control_response.
    if (titleFrom) this.proc.stdin.write(JSON.stringify({ type: "control_request", request_id: `title-${id}`,
      request: { subtype: "generate_session_title", description: titleFrom.slice(0, 2000), persist: true } }) + "\n");
    readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity }).on("line", line => {
      if (!line) return;
      let obj;
      try { obj = JSON.parse(line); } catch { return this.push("stderr", line); }
      if (obj.type === "control_request" && !this.takeRequest(obj)) return;
      if (obj.type === "control_cancel_request") {
        if (this.pending.delete(obj.request_id)) this.push("event", { type: "gui_answered", request_id: obj.request_id, summary: "withdrawn" });
        return;
      }
      this.guard(obj);
      this.watchBrowserUse(obj);
      this.accountCost(obj);
      this.push("event", obj);
      this.trackState(obj);
    });
    readline.createInterface({ input: this.proc.stderr, crlfDelay: Infinity }).on("line", line => {
      if (line) this.push("stderr", line);
    });
    this.proc.on("exit", () => { if (this.stopped) this.killGroup("SIGKILL"); }); // leftover tools hold the pipes
    this.proc.on("close", async (code, signal) => {
      clearTimeout(this.idleTimer);
      if (this.pw) { this.pw.runs.delete(this); this.pw.lastUsed = Date.now(); }
      this.exitCode = code ?? (signal ? -(os.constants.signals[signal] || 1) : -1);
      this.endedAt = Date.now();
      for (const rid of this.pending.keys()) this.push("event", { type: "gui_answered", request_id: rid, summary: "run ended" });
      this.pending.clear();
      // Messages that missed the run: the next prompt of the session, unless you stopped it, in
      // which case they go back to you (the page puts them in the prompt box).
      if (this.queued.length) {
        const text = this.queued.map(m => m.text).filter(t => t.trim()).join("\n\n"), images = this.queued.flatMap(m => m.images);
        this.queued = [];
        if (this.userStopped || !this.sessionId) this.push("event", { type: "gui_unqueued", text, images });
        else {
          const r = await startRun({ ...this.opts, prompt: text, images, session_id: this.sessionId, continue: false, fork: false,
                                     new_session_id: undefined }, this.cwd);
          if (r.body.run_id) this.push("event", { type: "gui_followup", run_id: r.body.run_id });
          else { this.push("stderr", `[gui] could not send the queued message: ${r.body.error}`);
                 this.push("event", { type: "gui_unqueued", text, images }); }
        }
      }
      this.push("exit", this.exitCode);
      this.done = true;
      for (const l of this.listeners) l(null);
    });
  }

  // When to close stdin. Closing it is what lets `claude -p` exit, but after that nothing more
  // can be written in, so a message typed then is only sent as the next prompt, after the run
  // ends. With background tasks (run_in_background shells, background agents) claude finishes
  // its turn and then waits for them, without a time limit here
  // (CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0), and each task's end starts a new turn. So stdin is
  // closed only when claude is idle and no background task is left:
  //  - session_state_changed "idle" (CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1) ends each turn;
  //  - background_tasks_changed lists the tasks still running.
  // A claude too old to send state events: close on the result instead, as before.
  trackState(obj) {
    if (obj.session_id && (obj.type === "result" || (obj.type === "system" && obj.subtype === "init")))
      this.sessionId = obj.session_id;
    if (obj.type === "result") {
      // A run can end with an extra, empty result (after a background agent's handback), so the
      // text is the last non-empty one; an error in any turn counts.
      if (typeof obj.result === "string" && obj.result.trim()) this.lastText = obj.result;
      if (obj.is_error) this.hadError = true;
      this.lastResult = obj;
    }
    if (obj.type === "system" && obj.subtype === "background_tasks_changed" && Array.isArray(obj.tasks)) {
      this.bgTasks = obj.tasks;
      // The last task ended while claude was idle: its result normally starts a turn right
      // away; if none comes, close after a grace period instead of keeping claude alive forever.
      if (!this.bgTasks.length && this.claudeState === "idle") this.armIdleClose();
    } else if (obj.type === "system" && obj.subtype === "session_state_changed") {
      this.claudeState = obj.state;
      clearTimeout(this.idleTimer);
      if (obj.state === "idle") this.endInputIfDone();
    } else if (obj.type === "result" && this.claudeState === null) {
      this.endInputIfDone();
    }
  }

  endInputIfDone() {
    if (!this.bgTasks.length && !this.pending.size) this.endInput();
  }

  // A control request from claude. can_use_tool (a tool approval, an AskUserQuestion, a plan to
  // approve) waits for you: it's kept and shown in the chat. Anything else this app can't answer
  // gets an error right away, so claude doesn't wait forever. Returns true to show the event.
  takeRequest(obj) {
    const r = obj.request || {};
    if (r.subtype === "can_use_tool") { this.pending.set(obj.request_id, obj); return true; }
    this.write({ type: "control_response", response: { subtype: "error", request_id: obj.request_id,
                 error: `claude-api-ui does not handle ${r.subtype} requests` } });
    return false;
  }

  // Your answer to a can_use_tool request: {behavior: "allow", updatedInput, updatedPermissions?}
  // or {behavior: "deny", message}. `summary` is the line the chat shows instead of the card.
  respond(requestId, response, summary) {
    if (!this.pending.has(requestId)) return false;
    this.pending.delete(requestId);
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    this.push("event", { type: "gui_answered", request_id: requestId, summary: String(summary || "") });
    return true;
  }

  // A control request to claude: interrupt (end the turn, as Esc in Claude Code), set_permission_mode,
  // set_model. Only while stdin is open.
  control(request) {
    if (!this.inputOpen || this.done) return false;
    return this.write({ type: "control_request", request_id: `gui-${this.id}-${++this.ctlSeq || (this.ctlSeq = 1)}`, request });
  }

  write(obj) {
    if (!this.inputOpen || this.done) return false;
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
    return true;
  }

  armIdleClose() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (this.claudeState === "idle") this.endInputIfDone(); }, IDLE_CLOSE_GRACE_MS);
    this.idleTimer.unref();
  }

  push(kind, payload) {
    this.events.push([kind, payload]);
    for (const l of this.listeners) l([kind, payload]);
  }

  // Once Claude uses a Playwright tool in this run, the app joins that browser connection and
  // keeps it open for later prompts (see keepPlaywrightConnected). Not before: connecting is what
  // makes the extension attach to your browser, which shouldn't happen for prompts that don't
  // use it.
  watchBrowserUse(obj) {
    if (this.browserUsed || obj.type !== "assistant" || !this.browser.startsWith("playwright")) return;
    const content = (obj.message && obj.message.content) || [];
    if (!content.some(b => b && b.type === "tool_use" && String(b.name).startsWith("mcp__playwright__"))) return;
    this.browserUsed = true;
    if (this.pw) keepPlaywrightConnected(this.pw);
  }

  // Adds run_cost_usd to each result event: the cost since the previous total. total_cost_usd is
  // a running total: it starts from the session's saved cost when resuming, and a run with
  // steering reports one result per turn, each including the earlier ones.
  accountCost(obj) {
    if (obj.type !== "result" || typeof obj.total_cost_usd !== "number") return;
    const t = obj.total_cost_usd;
    obj.run_cost_usd = t >= this.lastTotal ? t - this.lastTotal : t; // lower = nothing was restored
    this.lastTotal = t;
  }


  // Checks on the init event, before the model has done anything.
  guard(obj) {
    if (obj.type !== "system" || obj.subtype !== "init") return;
    // Not billed to the API key, and the user required that.
    const src = obj.apiKeySource;
    if (this.requireApiKey && !API_KEY_SOURCES.has(src)) {
      this.push("stderr", `[gui] apiKeySource is ${JSON.stringify(src)}, not an API key — stopping ` +
                          "(untick 'Require API key' to allow this).");
      return this.stop();
    }
    // Claude in Chrome was chosen but claude didn't load it. Without its tools Claude falls back
    // to shell commands like `open -na "Google Chrome"`, which can start a second Chrome with an
    // empty profile instead of using your windows, so stop instead.
    if (this.browser === "chrome" && !(obj.mcp_servers || []).some(m => m && m.name === CHROME_MCP)) {
      this.push("stderr", "[gui] Claude in Chrome did not load, so the run was stopped before Claude " +
        "could start a separate Chrome. Claude Code turns Claude in Chrome on only for sessions on a " +
        "claude.ai account, not for runs billed to an API key. To have Claude use your own Chrome " +
        "windows with the API key, pick Settings → Browser → \"Your Chrome (Playwright extension)\" " +
        "and install the Playwright extension in that Chrome profile.");
      return this.stop();
    }
  }

  killGroup(sig) {
    if (!this.proc.pid) return;
    try {
      if (process.platform === "win32") this.proc.kill(sig);
      else process.kill(-this.proc.pid, sig);
    } catch {}
  }

  // One more user message while the run goes on: written into claude ("sent"), or, once stdin has
  // closed, queued as the session's next prompt ("queued"). False once the run is over.
  steer(text, images) {
    if (this.done || this.stopped) return false;
    if (this.inputOpen) {
      this.interrupted = false;
      this.proc.stdin.write(userMessageLine(text, images));
      this.push("event", { type: "gui_prompt", text, images, steer: true });
      return "sent";
    }
    this.queued.push({ text, images });
    this.push("event", { type: "gui_prompt", text, images, queued: true });
    return "queued";
  }

  endInput() {
    if (!this.inputOpen) return;
    this.inputOpen = false;
    try { this.proc.stdin.end(); } catch {}
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.endInput();
    this.killGroup("SIGTERM");
    setTimeout(() => this.killGroup("SIGKILL"), 3000).unref();
  }
}

// Status of a session's latest run, for the dots in the sessions panel (as in the Claude app):
//   running     Claude is working
//   background  between turns, waiting for background tasks it started
//   attention   needs you: waits for an approval or an answer, or ended asking a question,
//               failed, or had tools denied
//   done        ended normally
// A run stopped with Esc has no status: you ended it yourself.
function sessionStatus() {
  const latest = new Map();
  for (const r of RUNS.values()) {
    if (!r.sessionId) continue;
    const cur = latest.get(r.sessionId);
    if (!cur || r.startedAt > cur.startedAt) latest.set(r.sessionId, r);
  }
  const out = {};
  for (const [sid, r] of latest) {
    let status;
    if (!r.done) status = r.pending.size || r.claudeState === "requires_action" ? "attention"
                       : r.claudeState === "idle" && r.bgTasks.length ? "background" : "running";
    else if (r.userStopped || r.interrupted) { out[sid] = { status: "", at: r.endedAt, run_id: r.id, active: false, started: r.startedAt, cwd: r.cwd }; continue; }
    else {
      const res = r.lastResult;
      const failed = r.exitCode !== 0 || !res || r.hadError || (res.permission_denials || []).length > 0;
      const asks = typeof r.lastText === "string" && /\?\s*$/.test(r.lastText.replace(/[`*_)\]\s]+$/, ""));
      status = failed || asks ? "attention" : "done";
    }
    out[sid] = { status, at: r.endedAt || r.startedAt, run_id: r.id, active: !r.done, started: r.startedAt,
                 cwd: r.cwd, mode: r.opts.permission_mode || "", model: r.opts.model || "" };
  }
  return out;
}

const PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"]);

// Starts a run from page options (or a follow-up run's). Returns { code, body }.
async function startRun(o, defaultCwd) {
  const cwd = normCwd(o.cwd) || defaultCwd;
  if (!isDir(cwd)) return { code: 400, body: { error: `not a directory: ${cwd}` } };
  autoImportSpaceMemory(cwd);
  const sid = o.session_id;
  if (sid && !sessionFile(cwd, sid))
    return { code: 400, body: { error: `session ${sid} is not stored for ${cwd}; a session keeps the folder it started in` } };
  const promptText = String(o.prompt || "");
  let images;
  try { images = checkImages(o.images); } catch (e) { return { code: 400, body: { error: e.message } }; }
  if (!promptText.trim() && !images.length) return { code: 400, body: { error: "empty prompt" } };
  o = { ...o, cwd, images };
  const prompt = userMessageLine(promptText, images);
  const [env, src] = apiKeyEnv();
  const require = o.require_api_key ?? true;
  if (require && !src)
    return { code: 400, body: { error: `ANTHROPIC_API_KEY is not set (env, ${SETTINGS_FILE} env, or ` +
                                       `${KEY_FILE}) and 'Require API key' is on` } };
  const id = crypto.randomBytes(8).toString("hex");
  if (!sid && !o.continue) o.new_session_id = crypto.randomUUID();
  const browser = String(o.browser || ""), kind = extensionBrowser(browser);
  let pw = null;
  if (browser.startsWith("playwright")) {
    const profile = String(o.browser_profile || "") || "Default";
    const bad = kind && checkProfile(kind, profile);
    if (bad) return { code: 400, body: { error: bad } };
    // The session's server. A fork or --continue gets its id only from claude, so that
    // run's server belongs to the run instead.
    const session = (!o.fork && sid) || o.new_session_id || `run-${id}`;
    try { pw = await ensurePlaywright({ browser, profile, session, cwd }); }
    catch (e) { return { code: 500, body: { error: e.message } }; }
    o.playwright_url = pw.url;
  }
  o.api_key_source = src;
  let argv;
  try { argv = buildArgv(o); } catch (e) { return { code: 400, body: { error: `extra args: ${e.message}` } }; }
  // Wait for background tasks however long they take (default: stop them 10 min after the
  // last turn), and report "running"/"idle", which decides when stdin closes (see Run).
  env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ??= "0";
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
  // Title: for a new session from this prompt; for a resumed one without a title (e.g. one
  // started before titles were made here) from its first prompt.
  let titleFrom = "";
  if (o.new_session_id) titleFrom = promptText.trim();
  else if (sid && !o.fork) {
    const f = sessionFile(cwd, sid);
    if (f && !storedTitle(f)) { try { titleFrom = sessionMeta(f).title || promptText.trim(); } catch {} }
  }
  let run;
  try {
    run = new Run(id, argv, cwd, prompt, env, !!require, o.session_id, browser, pw, titleFrom,
                  o, { text: promptText, images });
  } catch (e) { return { code: 500, body: { error: `cannot start ${CLAUDE_BIN}: ${e.message}` } }; }
  if (o.new_session_id) run.sessionId = o.new_session_id;
  RUNS.set(id, run);
  return { code: 200, body: { run_id: id, argv, cwd, images: images.length, session_id: run.sessionId } };
}

// The native folder dialog (macOS), for "Choose folder…" in the page, as in the Claude app.
// osascript brings its dialog to the front itself. Elsewhere: { unsupported: true }.
function pickFolder(start) {
  if (process.platform !== "darwin") return Promise.resolve({ unsupported: true });
  const loc = start && isDir(start) ? ` default location (POSIX file ${JSON.stringify(start)})` : "";
  const script = `POSIX path of (choose folder with prompt "Choose a folder for Claude to work in"${loc})`;
  return new Promise(resolve => {
    const p = spawn("osascript", ["-e", "tell me to activate", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d);
    p.on("error", e => resolve({ error: e.message }));
    p.on("close", code => {
      if (code === 0 && out.trim()) resolve({ path: normCwd(out.trim()) });
      else if (/-128/.test(err)) resolve({ cancelled: true });  // User canceled
      else resolve({ error: err.trim() || `osascript exited ${code}` });
    });
  });
}

// ---------- HTTP ------------------------------------------------------------

function sendJson(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": body.length });
  res.end(body);
}

function authorized(req, url) {
  const tok = Buffer.from(String(req.headers["x-token"] || url.searchParams.get("t") || ""));
  const want = Buffer.from(TOKEN);
  return tok.length === want.length && crypto.timingSafeEqual(tok, want);
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGES = 20;

// Pasted images: [{media_type, data (base64)}], validated.
function checkImages(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error("images must be a list");
  if (list.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images per prompt`);
  return list.map((im, i) => {
    if (!im || !IMAGE_TYPES.has(im.media_type)) throw new Error(`image ${i + 1}: type must be png, jpeg, gif or webp`);
    const data = String(im.data || "");
    if (!/^[A-Za-z0-9+/]+=*$/.test(data)) throw new Error(`image ${i + 1}: data is not base64`);
    if (data.length * 0.75 > 5 * 1024 * 1024) throw new Error(`image ${i + 1}: over the API's 5 MB limit`);
    return { media_type: im.media_type, data };
  });
}

// One stream-json input line: a user message with the images first, then the text.
function userMessageLine(text, images) {
  const content = images.map(im => ({ type: "image", source: { type: "base64", media_type: im.media_type, data: im.data } }));
  if (text.trim()) content.push({ type: "text", text });
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > 64 * 1024 * 1024) { reject(new Error("request too large")); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function stream(req, res, run) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const write = ([kind, payload]) => res.write(`event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`);
  run.events.forEach(write);
  res.write("event: replayed\ndata: null\n\n");  // the page: what follows is live
  if (run.done) return res.end();
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  const listener = ev => { if (ev) write(ev); else { cleanup(); res.end(); } };
  const cleanup = () => { clearInterval(ping); run.listeners.delete(listener); };
  run.listeners.add(listener);
  req.on("close", cleanup);
}

async function handle(req, res, defaultCwd) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
  if (!authorized(req, url))
    return sendJson(res, { error: "bad token — open the URL printed in the terminal" }, 403);
  const p = url.pathname, q = k => url.searchParams.get(k) || "";

  if (req.method === "GET") {
    if (p === "/") {
      const body = Buffer.from(fs.readFileSync(INDEX_HTML, "utf8").replace("__TOKEN__", TOKEN));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      return res.end(body);
    }
    if (p === "/api/info") {
      const [, src] = apiKeyEnv();
      return sendJson(res, { claude_bin: CLAUDE_BIN, default_cwd: defaultCwd, home: HOME, api_key_present: !!src, api_key_from: src });
    }
    if (p === "/api/sessions") return sendJson(res, listSessions(q("cwd")));
    if (p === "/api/sessions/all") return sendJson(res, listAllSessions(q("exclude")));
    if (p === "/api/spaces")
      return sendJson(res, coworkSpaces().map(({ memoryDir, ...sp }) => ({
        ...sp, imported: sp.folders.map(f => { try { return fs.readdirSync(claudeMemoryDir(f)).some(x => x.endsWith(".md")); } catch { return false; } }),
      })));
    if (p === "/api/history") return sendJson(res, sessionHistory(q("cwd"), q("id"), Number(q("before")) || 0));
    if (p === "/api/session-status") return sendJson(res, sessionStatus());
    if (p === "/api/subagents") return sendJson(res, listSubagents(q("cwd"), q("id")));
    if (p === "/api/subagent-history") return sendJson(res, subagentHistory(q("cwd"), q("id"), q("agent")));
    if (p === "/api/browser-profiles") {
      const kind = extensionBrowser(q("browser"));
      return sendJson(res, kind ? { profiles: browserProfiles(kind) } : { profiles: [] });
    }
    if (p.startsWith("/api/stream/")) {
      const run = RUNS.get(p.split("/").pop());
      return run ? stream(req, res, run) : sendJson(res, { error: "unknown run" }, 404);
    }
  } else if (req.method === "POST") {
    if (p === "/api/run") {
      let o;
      try { o = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }
      const r = await startRun(o, defaultCwd);
      return sendJson(res, r.body, r.code);
    }
    if (p === "/api/pick-folder") return sendJson(res, await pickFolder(q("start")));
    if (p.startsWith("/api/respond/")) {
      const run = RUNS.get(p.split("/").pop());
      if (!run) return sendJson(res, { error: "unknown run" }, 404);
      let o;
      try { o = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }
      const resp = o.response || {};
      if (resp.behavior !== "allow" && resp.behavior !== "deny") return sendJson(res, { error: "behavior must be allow or deny" }, 400);
      return sendJson(res, { ok: run.respond(String(o.request_id || ""), resp, o.summary) });
    }
    if (p.startsWith("/api/control/")) {
      const run = RUNS.get(p.split("/").pop());
      if (!run) return sendJson(res, { error: "unknown run" }, 404);
      let o;
      try { o = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }
      let request;
      if (o.subtype === "interrupt") request = { subtype: "interrupt" };
      else if (o.subtype === "set_permission_mode" && PERMISSION_MODES.has(o.mode)) request = { subtype: "set_permission_mode", mode: o.mode };
      else if (o.subtype === "set_model" && typeof o.model === "string") request = { subtype: "set_model", model: o.model || undefined };
      else return sendJson(res, { error: "unsupported control" }, 400);
      if (request.subtype === "interrupt") run.interrupted = true;  // you ended the turn: no "needs you" dot
      if (request.subtype === "set_permission_mode") run.opts.permission_mode = o.mode;
      if (request.subtype === "set_model") run.opts.model = o.model;
      return sendJson(res, { ok: run.control(request) });
    }
    if (p === "/api/spaces/memory") {
      let o;
      try { o = await readBody(req); } catch (e) { return sendJson(res, { error: e.message }, 400); }
      const folder = normCwd(o.folder);
      const space = coworkSpaces().find(sp => sp.id === o.id && sp.folders.includes(folder));
      if (!space) return sendJson(res, { error: "unknown space or folder" }, 404);
      try { return sendJson(res, importSpaceMemory(space, folder)); }
      catch (e) { return sendJson(res, { error: e.message }, 500); }
    }
    if (p.startsWith("/api/steer/")) {
      const run = RUNS.get(p.split("/").pop());
      if (!run) return sendJson(res, { error: "unknown run" }, 404);
      let o, images;
      try { o = await readBody(req); images = checkImages(o.images); }
      catch (e) { return sendJson(res, { error: e.message }, 400); }
      const text = String(o.prompt || "");
      if (!text.trim() && !images.length) return sendJson(res, { error: "empty prompt" }, 400);
      const how = run.steer(text, images);
      return sendJson(res, { ok: !!how, how, images: images.length });
    }
    if (p.startsWith("/api/stop/")) {
      const run = RUNS.get(p.split("/").pop());
      if (run) { run.userStopped = true; run.stop(); }
      return sendJson(res, { ok: !!run });
    }
  }
  sendJson(res, { error: "not found" }, 404);
}

// ---------- main ------------------------------------------------------------

const HELP = `claude-api-ui ${PKG.version} — local web UI for \`claude -p\`, billed to your API key

Usage: claude-api-ui [--cwd DIR] [--port N] [--no-browser]

  --cwd DIR      default working directory for claude (default: current directory)
  --port N       port to listen on, 127.0.0.1 only (default: 8765, or the next free one)
  --no-browser   don't open the browser, just print the URL
  -v, --version  print the version
  -h, --help     show this help

API key: ANTHROPIC_API_KEY from the environment, "env" in ~/.claude/settings.json,
or ~/.config/claude-api-ui/api_key. Set CLAUDE_BIN to use a specific claude binary.`;

function parseArgs(argv) {
  const a = { port: 8765, cwd: process.cwd(), browser: true };
  for (let i = 0; i < argv.length; i++) {
    let [k, v] = argv[i].split(/=(.*)/s);
    const val = () => {
      if (v === undefined) v = argv[++i];
      if (v === undefined) fail(`${k} needs a value`);
      return v;
    };
    if (k === "-h" || k === "--help") { console.log(HELP); process.exit(0); }
    else if (k === "-v" || k === "--version") { console.log(PKG.version); process.exit(0); }
    else if (k === "--no-browser") a.browser = false;
    else if (k === "--port") { a.port = Number(val()); if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) fail("bad --port"); }
    else if (k === "--cwd") a.cwd = val();
    else fail(`unknown option: ${argv[i]}`);
  }
  return a;
}

function fail(msg) { console.error(`claude-api-ui: ${msg}\n\n${HELP}`); process.exit(2); }

function listen(server, port, tries = 20) {
  return new Promise((resolve, reject) => {
    // Explicit listeners, removed on both outcomes: a callback passed to server.listen() stays
    // attached after an EADDRINUSE, so on a retry the first attempt's callback fired too and
    // reported the busy port instead of the one actually bound.
    const attempt = (p, left) => {
      const onListening = () => { server.off("error", onError); resolve(server.address().port); };
      const onError = e => {
        server.off("listening", onListening);
        if (e.code === "EADDRINUSE" && left > 1) attempt(p + 1, left - 1);
        else reject(e);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, "127.0.0.1");
    };
    attempt(port, tries);
  });
}

function openBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const defaultCwd = normCwd(a.cwd);
  if (!isDir(defaultCwd)) fail(`not a directory: ${defaultCwd}`);
  const server = http.createServer((req, res) => {
    handle(req, res, defaultCwd).catch(e => {
      if (!res.headersSent) sendJson(res, { error: String(e && e.message || e) }, 500);
      else res.end();
    });
  });
  let port;
  try { port = await listen(server, a.port); }
  catch (e) { console.error(`claude-api-ui: cannot listen: ${e.message}`); process.exit(1); }
  const url = `http://127.0.0.1:${port}/?t=${TOKEN}`;
  console.log(`claude-api-ui on ${url}\n  claude:  ${CLAUDE_BIN}\n  cwd:     ${defaultCwd}\n` +
              `  API key: ${apiKeyEnv()[1] || "NOT SET"}\n` +
              (IN_HOST_SESSION ? "  started inside a Claude Code session: its CLAUDE*/ANTHROPIC_* variables are not passed on\n" : "") +
              "Ctrl+C to quit.");
  if (a.browser) setTimeout(() => openBrowser(url), 400);
  setInterval(reapIdlePlaywright, 60000).unref();
  const quit = () => { for (const r of RUNS.values()) r.stop(); stopPlaywright(); setTimeout(() => process.exit(0), 200); };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}

main();
