// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { retrieveContext, tokenize } = require('./context-index');

const HEAVY_THREAD_BYTES = 20_000;
// Thread size at which the agent moves to a fresh chat on its own (the UI "heavy" hint stays at 20 KB).
const AUTO_FRESH_THREAD_BYTES = 60_000;
const AUTO_FRESH_COOLDOWN_TURNS = 4;

/**
 * Decide whether the next web turn should start a fresh chat seeded from the mission state.
 * Pure so it can be unit-tested; the controller supplies the live numbers.
 *
 * @param {{
 *   enabled?: boolean,
 *   threadBytes?: number,
 *   turnsSinceFresh?: number,
 *   hasAttachments?: boolean,
 *   thresholdBytes?: number,
 *   cooldownTurns?: number
 * }} [opts]
 * @returns {boolean}
 */
function shouldAutoFreshChat({
  enabled = true,
  threadBytes = 0,
  turnsSinceFresh = Infinity,
  hasAttachments = false,
  thresholdBytes = AUTO_FRESH_THREAD_BYTES,
  cooldownTurns = AUTO_FRESH_COOLDOWN_TURNS
} = {}) {
  if (!enabled || hasAttachments) return false;
  if (!(threadBytes >= thresholdBytes)) return false;
  return turnsSinceFresh >= cooldownTurns;
}

const TEXT_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.tsx', '.json', '.md', '.txt', '.yml', '.yaml', '.toml', '.ini',
  '.xml', '.svg', '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.hpp', '.cs', '.php', '.sql', '.sh', '.ps1', '.bat', '.vue', '.svelte', '.env'
]);

/**
 * @param {string} relPath
 * @returns {boolean}
 */
function isLikelyTextFile(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === 'readme') return true;
  const ext = path.extname(base);
  return TEXT_EXTENSIONS.has(ext);
}

/** @typedef {{ path: string, bytes: number, truncated: boolean }} PrepackedFile */

/**
 * `retrieved` lists the code chunks keyword retrieval added; it is absent when retrieval added nothing.
 *
 * @typedef {{
 *   attachedFiles: PrepackedFile[],
 *   promptSection: string,
 *   totalBytes: number,
 *   retrieved?: Array<{ path: string, lines: string, bytes: number, score: number }>
 * }} PrepackedContext
 */

/** @typedef {{ maxTotalBytes?: number, maxFileBytes?: number, maxFiles?: number }} PrepackLimits */

/**
 * Named-file pre-packing plus budgeted keyword retrieval (BM25) for whatever else the prompt mentions.
 * Retrieval fills only the leftover byte budget and adds nothing when no chunk scores well.
 *
 * @param {string | null | undefined} workspaceRoot
 * @param {string} [userPrompt]
 * @param {string[]} [fileList] project-relative paths
 * @param {PrepackLimits & { retrieval?: boolean, retrievalHint?: string }} [opts]
 * @returns {PrepackedContext}
 */
function prepackWorkspaceContextForPrompt(workspaceRoot, userPrompt = '', fileList = [], opts = {}) {
  const base = prepackNamedFilesOnly(workspaceRoot, userPrompt, fileList, opts);
  const totalBudget = (opts && opts.maxTotalBytes) || 10_500;
  const budget = Math.min(totalBudget - base.totalBytes, 4500);
  // A bare "proceed" carries no keywords; borrow recent turns / touched paths for retrieval only.
  const hint = String((opts && opts.retrievalHint) || '');
  const query = tokenize(userPrompt).length < 4 && hint ? `${userPrompt || ''} ${hint}` : String(userPrompt || '');
  if (!workspaceRoot || !query.trim() || budget < 800 || (opts && opts.retrieval === false)) {
    return base;
  }
  try {
    const hits = retrieveContext(workspaceRoot, query, {
      maxBytes: budget,
      exclude: base.attachedFiles.filter((f) => !f.truncated).map((f) => f.path)
    });
    if (!hits.section) return base;
    return {
      ...base,
      promptSection: [base.promptSection, hits.section].filter(Boolean).join('\n\n'),
      totalBytes: base.totalBytes + hits.bytes,
      retrieved: hits.files
    };
  } catch (_) {
    return base;
  }
}

/**
 * Locally pre-pack files explicitly referenced in the user's prompt — or all small entry files
 * in a tiny project — into Turn 1 so the AI skips 2-3 exploratory tool rounds at zero extra cost.
 *
 * @param {string | null | undefined} workspaceRoot
 * @param {string} [userPrompt]
 * @param {string[]} [fileList] project-relative paths
 * @param {PrepackLimits} [limits]
 * @returns {PrepackedContext}
 */
function prepackNamedFilesOnly(
  workspaceRoot,
  userPrompt = '',
  fileList = [],
  { maxTotalBytes = 10_500, maxFileBytes = 5_500, maxFiles = 5 } = {}
) {
  if (!workspaceRoot || !Array.isArray(fileList) || fileList.length === 0) {
    return { attachedFiles: [], promptSection: '', totalBytes: 0 };
  }

  const promptLow = String(userPrompt || '').toLowerCase();
  const candidates = [];
  const seen = new Set();

  const addCandidate = (rel, priority) => {
    const clean = String(rel || '').replace(/\\/g, '/');
    const key = clean.toLowerCase();
    if (!clean || seen.has(key) || !isLikelyTextFile(clean)) return;
    if (/\.min\.(?:js|css)$/i.test(clean) || /(?:package-lock|yarn\.lock|pnpm-lock)/i.test(clean)) return;
    seen.add(key);
    candidates.push({ rel: clean, priority });
  };

  // 1. Files explicitly named in the user prompt (highest priority)
  for (const rel of fileList) {
    const clean = String(rel || '').replace(/\\/g, '/');
    const low = clean.toLowerCase();
    const base = path.basename(low);
    if (promptLow.includes(low) || (base.length >= 4 && promptLow.includes(base))) {
      addCandidate(clean, 100);
    }
  }

  // 2. Small projects (<= 12 files): pre-pack small text/markdown/source files (e.g. audit notes, index.html, package.json)
  if (fileList.length <= 12) {
    for (const rel of fileList) {
      const base = path.basename(String(rel || '')).toLowerCase();
      const prio = /^(?:index\.html|styles?\.css|app\.(?:js|ts|jsx|tsx)|main\.(?:js|ts|py)|script\.js|package\.json|readme\.md)$/.test(base)
        ? 60
        : (/\.md$/i.test(base) ? 50 : 40);
      addCandidate(rel, prio);
    }
  } else if (candidates.length === 0) {
    // Larger project with no filename named: include package.json / README only if tiny
    for (const rel of fileList) {
      const base = path.basename(String(rel || '')).toLowerCase();
      if (base === 'package.json' || base === 'index.html') {
        addCandidate(rel, 30);
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);

  const attachedFiles = [];
  const blocks = [];
  let totalBytes = 0;

  for (const item of candidates) {
    if (attachedFiles.length >= maxFiles || totalBytes >= maxTotalBytes) break;
    const absPath = path.resolve(workspaceRoot, item.rel);
    if (!absPath.toLowerCase().startsWith(path.resolve(workspaceRoot).toLowerCase())) continue;

    let stat;
    try {
      stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > maxFileBytes * 2) continue;
    } catch (_) {
      continue;
    }

    let text;
    try {
      const buf = fs.readFileSync(absPath);
      if (buf.includes(0)) continue; // skip binary
      text = buf.toString('utf8');
    } catch (_) {
      continue;
    }

    const remaining = maxTotalBytes - totalBytes;
    const sliceLimit = Math.min(maxFileBytes, remaining);
    if (sliceLimit < 200) break;

    let snippet = text;
    let truncated = false;
    if (Buffer.byteLength(text, 'utf8') > sliceLimit) {
      snippet = `${text.slice(0, sliceLimit)}\n/* ... truncated (${text.length - sliceLimit} chars omitted; use read_text_file with start_line/end_line if needed) */`;
      truncated = true;
    }

    const usedBytes = Buffer.byteLength(snippet, 'utf8');
    totalBytes += usedBytes;
    attachedFiles.push({ path: item.rel, bytes: usedBytes, truncated });
    const ext = path.extname(item.rel).slice(1).toLowerCase() || '';
    blocks.push(`### ${item.rel}${truncated ? ' (truncated)' : ''}\n\`\`\`${ext}\n${snippet}\n\`\`\``);
  }

  if (blocks.length === 0) {
    return { attachedFiles: [], promptSection: '', totalBytes: 0 };
  }

  const promptSection = `Pre-loaded project files (already read locally — do NOT re-read these unless truncated):\n${blocks.join('\n\n')}`;
  return { attachedFiles, promptSection, totalBytes };
}

/**
 * Compact a tool result JSON string for web chats so tool replies don't bloat thread history.
 *
 * @param {string} toolName
 * @param {string} rawResultJson
 * @param {{ tokenSaver?: boolean }} [opts]
 * @returns {string}
 */
function compactToolResultForWeb(toolName, rawResultJson, { tokenSaver = true } = {}) {
  const raw = String(rawResultJson || '');
  if (!tokenSaver) return raw;

  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return raw.slice(0, 3800);

    if (toolName === 'propose_plan') {
      const slim = {
        status: obj.status,
        done_steps: obj.done_steps,
        total_steps: obj.total_steps
      };
      if (obj.errors) slim.errors = obj.errors;
      if (obj.failed_steps && obj.failed_steps.length > 0) slim.failed_steps = obj.failed_steps;
      return JSON.stringify(slim);
    }

    if (toolName === 'search_text' && Array.isArray(obj.matches) && obj.matches.length > 25) {
      const extra = obj.matches.length - 25;
      obj.matches = obj.matches.slice(0, 25).map((m) => (
        m && typeof m.text === 'string' && m.text.length > 160 ? { ...m, text: m.text.slice(0, 160) } : m
      ));
      obj.capped_for_token_saver = `${extra} more matches omitted; narrow the query or dir`;
      return JSON.stringify(obj);
    }

    if (toolName === 'run_command') {
      const trimTail = (s, lim) => {
        const str = String(s || '');
        if (str.length <= lim) return str;
        return `...(trimmed ${str.length - lim} chars)...\n${str.slice(-lim)}`;
      };
      return JSON.stringify({
        status: obj.status,
        exit_code: obj.exit_code,
        timed_out: obj.timed_out || undefined,
        stdout: trimTail(obj.stdout, 1200),
        stderr: trimTail(obj.stderr, 1200)
      });
    }

    if ((toolName === 'read_text_file' || toolName === 'read_document') && typeof obj.content === 'string' && obj.content.length > 5200) {
      return JSON.stringify({
        ...obj,
        content: `${obj.content.slice(0, 3600)}\n... [middle omitted] ...\n${obj.content.slice(-1400)}\n... [trimmed ${obj.content.length - 5000} chars; call with updated offset/line range if needed]`,
        trimmed_for_token_saver: true
      });
    }
  } catch (_) {}

  if (raw.length > 4000) {
    return `${raw.slice(0, 3900)}... [trimmed ${raw.length - 3900} chars]`;
  }
  return raw;
}

/**
 * A tool call in either the OpenAI shape (`function.name`) or the flat shape (`name`).
 *
 * @typedef {{
 *   function?: { name?: string, arguments?: string | Record<string, any> },
 *   name?: string,
 *   arguments?: string | Record<string, any>
 * }} ToolCall
 */

/** @typedef {{ resultJson?: string | Record<string, any>, content?: string | Record<string, any> }} ToolResult */

/**
 * Determine whether a tool turn cleanly finished with a final `propose_plan` apply,
 * allowing us to skip sending a redundant "[Local Tool Result]" message back to the AI!
 *
 * @param {ToolCall[]} [toolCalls]
 * @param {ToolResult[]} [toolResults]
 * @param {{ tokenSaver?: boolean }} [opts]
 * @returns {boolean}
 */
function shouldStopAfterCleanPlan(toolCalls = [], toolResults = [], { tokenSaver = true } = {}) {
  if (!tokenSaver) return false;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false;
  if (toolCalls.length !== toolResults.length) return false;

  let sawAppliedPlan = false;

  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i];
    const name = call?.function?.name || call?.name || '';
    if (name !== 'propose_plan') return false;

    let args = {};
    try {
      const rawArgs = call?.function?.arguments ?? call?.arguments ?? '{}';
      args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
    } catch (_) {
      return false;
    }

    if (args && (args.continue_after === true || args.final === false)) {
      return false;
    }

    let resObj = null;
    try {
      const rawRes = toolResults[i]?.resultJson ?? toolResults[i]?.content ?? '';
      resObj = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
    } catch (_) {
      return false;
    }

    if (!resObj || resObj.status !== 'applied') {
      return false;
    }
    sawAppliedPlan = true;
  }

  return sawAppliedPlan;
}

/**
 * Detect false refusals where Claude/ChatGPT/Gemini mistakenly thinks the user pasted
 * `[Knitz]` into a regular standalone web chat instead of recognizing the live desktop bridge.
 *
 * @param {string} [text]
 * @returns {boolean}
 */
function isBridgeRefusalReply(text = '') {
  const s = String(text || '');
  if (!s || /```agent_tool\b/i.test(s) || /"tool_calls"\s*:/.test(s)) return false;

  const patterns = [
    /i['’]?m\s+in\s+(?:the\s+)?regular\s+(?:claude|chatgpt|gemini)\s+chat/i,
    /agent_tool\b[^.\n]{0,80}\b(?:won['’]?t|will\s+not|can['’]?t|cannot|don['’]?t)\s+run\s+(?:in\s+this\s+chat|here)/i,
    /(?:can['’]?t|cannot|unable\s+to)\s+(?:emit|output|send|use)\s+(?:an?\s+)?`?agent_tool`?\b/i,
    /(?:can['’]?t|cannot|unable\s+to)\s+(?:reach|access|run|see|modify|edit)[^.\n]{0,80}\b(?:local\s+folder|agent_tool|your\s+repo|your\s+disk|commands?\s+from\s+this\s+chat)/i,
    /(?:don['’]?t|do\s+not)\s+have\s+(?:a\s+)?(?:live\s+)?(?:desktop\s+bridge|local\s+filesystem|local\s+file|local\s+shell|filesystem\/shell|shell\s+tools?|disk|terminal|command)\b/i,
    /\bno\s+(?:live\s+)?(?:desktop\s+bridge|local\s+(?:file|filesystem|shell|disk|terminal)\s+(?:access|tools?))\b/i,
    /doesn['’]?t\s+give\s+me\s+local\s+access/i,
    /uploads?\s+folder\s+here\s+is\s+(?:still\s+)?empty/i,
    /send\s+(?:the\s+)?request\s+through\s+(?:the\s+)?(?:hub|knitz)\s+itself/i,
    /pasted\s+(?:this\s+)?from\s+(?:your\s+)?knitz/i
  ];
  return patterns.some((re) => re.test(s));
}

module.exports = {
  HEAVY_THREAD_BYTES,
  AUTO_FRESH_THREAD_BYTES,
  shouldAutoFreshChat,
  prepackWorkspaceContextForPrompt,
  compactToolResultForWeb,
  shouldStopAfterCleanPlan,
  isBridgeRefusalReply
};
