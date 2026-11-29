import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { checkout, gitCommonDir } from "./repository.mjs";

// Session-keyed mechanical prompt capture via documented UserPromptSubmit /
// beforeSubmitPrompt / PreInvocation hooks. Only prompt-submit hooks ever write
// to the prompt store.

export const MAX_DIALOGUE_BYTES = 40_000;

// Verified session env var resolution order (R8):
// 1. FR_SESSION_ID (Claude CLAUDE_ENV_FILE / Cursor sessionStart env)
// 2. CODEX_THREAD_ID
// 3. CODEX_SESSION_ID
// 4. CLAUDE_CODE_SESSION_ID
// 5. CURSOR_CONVERSATION_ID
// 6. ANTIGRAVITY_CONVERSATION_ID
export function resolveEnvSessionId(env = process.env) {
  return [
    env.FR_SESSION_ID,
    env.CODEX_THREAD_ID,
    env.CODEX_SESSION_ID,
    env.CLAUDE_CODE_SESSION_ID,
    env.CURSOR_CONVERSATION_ID,
    env.ANTIGRAVITY_CONVERSATION_ID
  ].find((value) => typeof value === "string" && value.trim())?.trim() || null;
}

export function parseHookInput(rawText, env = process.env, explicitHost = null) {
  let payload = {};
  try { payload = JSON.parse(String(rawText || "").trim() || "{}"); }
  catch { payload = {}; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};

  const isSubagent = Boolean(payload.agent_id);

  const prompt = [payload.prompt, payload.user_prompt, payload.lastUserInput, payload.message, payload.text]
    .find((value) => typeof value === "string" && value.trim())?.trim() || null;

  const sessionId = [
    payload.session_id,
    payload.conversation_id,
    payload.conversationId,
    payload.sessionId,
    payload.thread_id,
    resolveEnvSessionId(env)
  ].find((value) => typeof value === "string" && value.trim())?.trim() || null;

  const cwd = [
    payload.cwd,
    Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : null,
    Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : null,
    env.PWD
  ].find((value) => typeof value === "string" && value.trim())?.trim() || process.cwd();

  const workspaceCandidates = [
    payload.cwd,
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
    ...(Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [])
  ].filter((value) => typeof value === "string" && value.trim());

  const event = String(payload.hook_event_name || payload.hookEventName || payload.event || "");
  const isDevinEnvOrPayload = Boolean(
    env?.DEVIN_MODEL ||
    env?.DEVIN_PERMISSION_MODE ||
    env?.DEVIN_SANDBOX ||
    payload.prompt_id !== undefined ||
    String(payload.transcript_path || "").includes("/devin/")
  );
  const host = typeof explicitHost === "string" && explicitHost.trim()
    ? explicitHost.trim()
    : payload.hookEventName || Array.isArray(payload.workspacePaths)
      ? "agy"
      : event === "beforeSubmitPrompt" || Array.isArray(payload.workspace_roots)
        ? "cursor"
        : env?.CODEX_THREAD_ID || env?.CODEX_SESSION_ID || payload.model_provider === "openai"
          ? "codex"
          : isDevinEnvOrPayload
            ? "devin"
            : event === "UserPromptSubmit" || payload.session_id
              ? "claude"
              : "hook";

  return { prompt, sessionId, cwd, workspaceCandidates, host, isSubagent, payload };
}

export async function readConfiguredProjects(stateRoot, { strict = false } = {}) {
  let files;
  try {
    files = (await readdir(path.join(stateRoot, "projects"))).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if (error.code === "ENOENT" || !strict) return [];
    throw error;
  }
  const projects = [];
  for (const file of files) {
    const full = path.join(stateRoot, "projects", file);
    try {
      const parsed = JSON.parse(await readFile(full, "utf8"));
      if (!parsed?.id || !parsed?.repoPath) {
        if (strict) throw new Error(`Invalid project file ${full}: missing id or repoPath`);
        continue;
      }
      projects.push(parsed);
    } catch (error) {
      if (strict) throw error;
    }
  }
  return projects;
}

export async function capturePromptFromHook(rawText, { store, cwd = null, env = process.env, host = null } = {}) {
  if (env?.FR_REVIEWER_SUBPROCESS === "1") return { captured: false, reason: "reviewer-subprocess" };
  const parsed = parseHookInput(rawText, env, host);
  // Ignore Codex subagent prompt events (payload.agent_id present) so delegated
  // subagent prompts are never recorded as verbatim user words (R8).
  if (parsed.isSubagent) return { captured: false, reason: "subagent-prompt" };
  if (!parsed.prompt) return { captured: false, reason: "empty-prompt" };
  // Skip writing sessionless prompts instead of storing under "default" (P5).
  if (!parsed.sessionId) return { captured: false, reason: "missing-session-id" };

  const candidateDirs = cwd ? [cwd, ...parsed.workspaceCandidates] : [parsed.cwd, ...parsed.workspaceCandidates];
  const projects = await readConfiguredProjects(store.root);
  let matched = null;
  let targetCwd = cwd || parsed.cwd;
  for (const dir of candidateDirs) {
    const currentCommon = await gitCommonDir(dir);
    if (!currentCommon) continue;
    for (const project of projects) {
      const projectCommon = project.commonDir || await gitCommonDir(project.repoPath);
      if (projectCommon && projectCommon === currentCommon) {
        matched = project;
        targetCwd = dir;
        break;
      }
    }
    if (matched) break;
  }
  if (!matched) {
    const anyGit = await gitCommonDir(targetCwd);
    return { captured: false, reason: anyGit ? "unregistered-repo" : "not-git" };
  }

  const sid = parsed.sessionId;
  // Deduplicate consecutive identical (conversationId, lastUserInput) steps ONLY on
  // Antigravity PreInvocation (which fires before every model step in a turn, R8).
  if (parsed.host === "agy") {
    const prior = await store.prompts(matched.id, sid);
    if (prior.length && prior[prior.length - 1].prompt === parsed.prompt) {
      return { captured: false, reason: "duplicate-prompt", project: matched.id, sessionId: sid };
    }
  }

  let gitState = { branch: "HEAD", head: null };
  try { gitState = await checkout(targetCwd); } catch {}

  const record = await store.appendPrompt(matched.id, {
    host: parsed.host,
    sessionId: sid,
    branch: gitState.branch,
    head: gitState.head,
    prompt: parsed.prompt
  });
  return { captured: true, project: matched.id, sessionId: record.sessionId, record };
}

function sliceUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "… (truncated)";
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let cut = Buffer.from(text, "utf8").subarray(0, targetBytes).toString("utf8");
  // Drop any trailing replacement char from splitting a multi-byte UTF-8 sequence.
  cut = cut.replace(/\uFFFD+$/, "");
  return `${cut}${suffix}`;
}

export function formatCappedPrompts(entries, maxBytes = MAX_DIALOGUE_BYTES) {
  if (!entries.length) return "";
  const blocks = entries.map((entry, index) => `[Prompt ${index + 1}${entry.ts ? ` · ${entry.ts}` : ""}]\n${String(entry.prompt || "")}`);
  const full = blocks.join("\n\n");
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;

  if (blocks.length === 1) return sliceUtf8(blocks[0], maxBytes);

  const marker = `\n\n… (middle prompts omitted to fit ${maxBytes}B budget) …\n\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const headCap = Math.max(64, Math.floor((maxBytes - markerBytes) * 0.35));
  const cappedFirst = sliceUtf8(blocks[0], headCap);
  const prefix = `${cappedFirst}${marker}`;
  let bytes = Buffer.byteLength(prefix, "utf8");

  const tail = [];
  for (let index = blocks.length - 1; index >= 1; index -= 1) {
    const sepBytes = tail.length ? 2 : 0;
    const remaining = maxBytes - bytes - sepBytes;
    if (remaining <= 40) break;
    const block = blocks[index];
    const size = Buffer.byteLength(block, "utf8");
    if (size <= remaining) {
      tail.unshift(block);
      bytes += size + sepBytes;
    } else if (tail.length === 0) {
      // Always preserve the newest user prompt/pivot even if it is huge itself.
      tail.unshift(sliceUtf8(block, remaining));
      break;
    } else {
      break;
    }
  }
  return `${prefix}${tail.join("\n\n")}`.trim();
}

// Resolve prompts for the active session in exact R8 order (--session <id>, then
// resolveEnvSessionId). Never throws when no session ID is present or when no
// prompts were captured for that session (R8): notes the limitation instead.
export async function buildUserContract({
  store,
  project,
  sessionId = null,
  env = process.env,
  brr = null,
  decisions = [],
  maxBytes = MAX_DIALOGUE_BYTES
}) {
  const explicitSession = sessionId ? String(sessionId).trim() : null;
  const envSession = !explicitSession ? resolveEnvSessionId(env) : null;
  const resolvedSession = explicitSession || envSession;
  const selected = resolvedSession ? await store.prompts(project.id, resolvedSession) : [];

  const sections = [];
  if (brr?.text) {
    sections.push(`### Plan document (--brr — context, not hook-verified user words)\n${brr.text.trim().slice(0, maxBytes)}`);
  }
  if (selected.length) {
    const budget = Math.max(8_000, maxBytes - Buffer.byteLength(sections.join("\n\n"), "utf8"));
    sections.push(`### VERBATIM USER PROMPTS (session ${resolvedSession}; chronological — later user instructions override earlier ones. A single session's prompts may cover multiple branches or PRs.)\n${formatCappedPrompts(selected, budget)}`);
  } else {
    const reason = resolvedSession
      ? `No hook-captured user prompts were found for session '${resolvedSession}'`
      : "No active session ID was resolved from --session or host environment variables";
    const decisionNote = decisions.length ? ", agent-recorded `fr decide` entries," : "";
    sections.push(`### LIMITATION: NO HOOK-CAPTURED USER PROMPTS\n${reason}. Note this limitation in \`summary\` and review intent against commit messages, \`--notes\`${decisionNote} and \`--brr\` plan docs (putting unsettled product choices in \`questions\`), rather than returning \`NO_GO\` solely because prompts were not captured.`);
  }
  return {
    text: sections.join("\n\n"),
    sessionId: resolvedSession || null,
    hasBrr: Boolean(brr?.text),
    promptCount: selected.length
  };
}
