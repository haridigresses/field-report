import { access, appendFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectInstalledHosts, HOST_SPECS } from "./install.mjs";
import { quote } from "./machines.mjs";
import { capturePromptFromHook, readConfiguredProjects } from "./prompts.mjs";
import { gitCommonDir } from "./repository.mjs";
import { describePlans, describeTodos, plansFor, todosFor } from "./store.mjs";

const HOOK_MARKER = " _hook ";
const LEGACY_CURSOR_ONBOARDING = "field-report/cursor-onboarding.py";

export function buildEnabledSessionBanner(matched, sessionId) {
  const sessionHint = sessionId ? ` (session: ${sessionId})` : "";
  const sessionFlag = sessionId ? ` --session ${sessionId}` : "";
  return [
    `Field Report ACTIVE for repository '${matched.id}'${sessionHint} (base: ${matched.baseBranch || "main"}).`,
    `- Rule #1: The user's word always rules. Never skip 'fr crr' or 'fr mrr' on your own or infer a skip from casual/urgent phrasing. Only if the user explicitly says to skip Field Report, open a normal PR ('gh pr create' — no '--draft' requirement; 'fr status' shows 'no MRR'). Never auto-open a PR, and never merge a PR unless the user explicitly says to merge it.`,
    `- Terminology: whenever 'Field Report', 'BRR', 'MRR', 'TRR', or 'CRR' is requested (including audits and architecture reviews), load the 'field-report' or 'brr' skill and use the configured panel ('fr seats').`,
    `- Todos: ${describeTodos(todosFor(matched), matched)}`,
    `- Plans: ${describePlans(plansFor(matched))}`,
    `- Workflow: before 'git commit' on a commit you intend to keep, stage changes ('git add') and run 'fr crr'; before opening a PR, run 3-seat 'fr mrr${sessionFlag}' until 'fr gate open' is READY; quote user answers verbatim with 'fr decide "<exact user quote>"'; never dismiss failing CI checks as baseline without reading every failing job's log ('gh run view <run-id> --log-failed').`
  ].join("\n");
}

function emptyHookOutput({ isCursorPrompt = false } = {}) {
  return {
    exitCode: 0,
    stdout: isCursorPrompt ? `${JSON.stringify({ continue: true })}\n` : "{}\n",
    stderr: ""
  };
}

// Passive, non-blocking host hook handler (R2, R3, R8).
// Every hook path ALWAYS exits 0 (even on internal errors) so a hook can never block tool execution.
export async function handleHostHook(event, rawStdin, { store, cwd = process.cwd(), env = process.env, host = null } = {}) {
  let payload = {};
  try { payload = JSON.parse(String(rawStdin || "").trim() || "{}"); } catch { payload = {}; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};

  const eventName = String(payload.hook_event_name || payload.hookEventName || payload.event || "");
  const isAntigravity = host === "agy" || Boolean(payload.hookEventName || Array.isArray(payload.workspacePaths) || payload.toolCall);
  const isCursor = !isAntigravity && (
    host === "cursor" ||
    eventName === "sessionStart" ||
    eventName === "preCompact" ||
    eventName === "beforeSubmitPrompt" ||
    Array.isArray(payload.workspace_roots)
  );

  try {
    if (env?.FR_REVIEWER_SUBPROCESS === "1") {
      return emptyHookOutput({ isCursorPrompt: isCursor && event === "prompt-submit" });
    }
    if (event === "prompt-submit") {
      await capturePromptFromHook(rawStdin, { store, cwd: payload.cwd || null, env, host }).catch(() => {});
      return emptyHookOutput({ isCursorPrompt: isCursor });
    }

    if (event === "session-start") {
      const sessionId = [
        payload.session_id,
        payload.conversation_id,
        payload.conversationId,
        payload.sessionId
      ].find((val) => typeof val === "string" && val.trim())?.trim() || null;

      if (sessionId && env.CLAUDE_ENV_FILE && /^[A-Za-z0-9._:-]+$/.test(sessionId)) {
        await appendFile(env.CLAUDE_ENV_FILE, `export FR_SESSION_ID=${quote(sessionId)}\n`).catch(() => {});
      }

      const candidateDirs = [
        payload.cwd,
        ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
        ...(Array.isArray(payload.workspace_roots) ? payload.workspace_roots : []),
        cwd
      ].filter((entry) => typeof entry === "string" && entry.trim());

      const projects = await readConfiguredProjects(store.root);
      let matched = null;
      for (const dir of candidateDirs) {
        const currentCommon = await gitCommonDir(dir);
        if (!currentCommon) continue;
        for (const project of projects) {
          const projectCommon = project.commonDir || await gitCommonDir(project.repoPath);
          if (projectCommon && projectCommon === currentCommon) { matched = project; break; }
        }
        if (matched) break;
      }

      // Non-FR repository: 0 tokens ({}).
      if (!matched) return emptyHookOutput();

      const message = buildEnabledSessionBanner(matched, sessionId);
      if (isAntigravity) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }] })}\n`,
          stderr: ""
        };
      }
      if (isCursor) {
        const body = {
          additional_context: message,
          ...(eventName === "preCompact" ? { user_message: message } : {}),
          ...(sessionId ? { env: { FR_SESSION_ID: sessionId } } : {})
        };
        return { exitCode: 0, stdout: `${JSON.stringify(body)}\n`, stderr: "" };
      }
      if (eventName === "PreCompact") {
        return { exitCode: 0, stdout: `${JSON.stringify({ systemMessage: message })}\n`, stderr: "" };
      }
      if (eventName === "PostCompaction") {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PostCompaction", additionalContext: message } })}\n`,
          stderr: ""
        };
      }
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message } })}\n`,
        stderr: ""
      };
    }

    return emptyHookOutput();
  } catch {
    return emptyHookOutput({ isCursorPrompt: isCursor && event === "prompt-submit" });
  }
}

async function writeJsonAtomic(file, data, { mode } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  let target = file;
  try { target = await realpath(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temp = `${target}.${process.pid}.next`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, mode ? { mode } : undefined);
  await rename(temp, target);
}

function isOurHookGroup(group) {
  return Array.isArray(group?.hooks) && group.hooks.some((h) => String(h?.command || "").includes(HOOK_MARKER));
}

function hookShellCommand(frBin, sub, hostName = null, fallbackJson = "{}") {
  const hostSuffix = hostName ? ` --host ${hostName}` : "";
  return `${quote(frBin)} _hook ${sub}${hostSuffix} || printf '${fallbackJson}\\n'`;
}

function buildGroupHooks(priorHooks, frBin, specs, hostName = null) {
  const hooks = priorHooks && typeof priorHooks === "object" && !Array.isArray(priorHooks) ? { ...priorHooks } : {};
  // Strip any legacy PreToolUse entries we previously installed; never install PreToolUse (R2).
  if (Array.isArray(hooks.PreToolUse)) {
    const kept = hooks.PreToolUse.filter((item) => !isOurHookGroup(item));
    if (kept.length) hooks.PreToolUse = kept;
    else delete hooks.PreToolUse;
  }
  for (const { eventName, matcher, sub } of specs) {
    const prior = Array.isArray(hooks[eventName]) ? hooks[eventName].filter((item) => !isOurHookGroup(item)) : [];
    const entry = {
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command: hookShellCommand(frBin, sub, hostName) }]
    };
    hooks[eventName] = [...prior, entry];
  }
  return hooks;
}

export async function installHostHooks({ frBin, repoRoot = null, home = os.homedir(), env = null, installedHosts = null }) {
  const present = new Set(installedHosts || await detectInstalledHosts(home, { env }));
  const skipped = HOST_SPECS.map((spec) => spec.id).filter((id) => !present.has(id));
  const modified = [];

  let codexHooksPath = null;
  let claudeSettingsPath = null;
  let cursorHooksPath = null;
  let agyHooksPath = null;
  let agyPluginJsonPath = null;
  let devinConfigPath = null;

  // 1. Codex (~/.codex/hooks.json): SessionStart (startup|clear|compact) + UserPromptSubmit
  if (present.has("codex")) {
    codexHooksPath = path.join(home, ".codex", "hooks.json");
    let codex = {};
    try { codex = JSON.parse(await readFile(codexHooksPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error(`Cannot parse ${codexHooksPath}: ${error.message}`); }
    if (!codex || typeof codex !== "object" || Array.isArray(codex)) codex = {};
    codex.hooks = buildGroupHooks(codex.hooks, frBin, [
      { eventName: "SessionStart", matcher: "startup|clear|compact", sub: "session-start" },
      { eventName: "UserPromptSubmit", matcher: "", sub: "prompt-submit" }
    ], "codex");
    await writeJsonAtomic(codexHooksPath, codex);
    modified.push(codexHooksPath);
  }

  // 2. Claude Code (~/.claude/settings.json): SessionStart + PreCompact + UserPromptSubmit
  if (present.has("claude")) {
    claudeSettingsPath = path.join(home, ".claude", "settings.json");
    let claude = {};
    try { claude = JSON.parse(await readFile(claudeSettingsPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error(`Cannot parse ${claudeSettingsPath}: ${error.message}`); }
    if (!claude || typeof claude !== "object" || Array.isArray(claude)) claude = {};
    claude.hooks = buildGroupHooks(claude.hooks, frBin, [
      { eventName: "SessionStart", matcher: "", sub: "session-start" },
      { eventName: "PreCompact", matcher: "", sub: "session-start" },
      { eventName: "UserPromptSubmit", matcher: "", sub: "prompt-submit" }
    ], "claude");
    await writeJsonAtomic(claudeSettingsPath, claude);
    modified.push(claudeSettingsPath);
  }

  // 3. Cursor (~/.cursor/hooks.json): sessionStart + preCompact + beforeSubmitPrompt
  if (present.has("cursor")) {
    cursorHooksPath = path.join(home, ".cursor", "hooks.json");
    let cursor = { version: 1, hooks: {} };
    try { cursor = JSON.parse(await readFile(cursorHooksPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error(`Cannot parse ${cursorHooksPath}: ${error.message}`); }
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) cursor = { version: 1, hooks: {} };
    if (!cursor.version) cursor.version = 1;
    const chooks = cursor.hooks && typeof cursor.hooks === "object" && !Array.isArray(cursor.hooks) ? { ...cursor.hooks } : {};

    const isOurCursorEntry = (item) => {
      const cmd = String(item?.command || "");
      return cmd.includes(HOOK_MARKER) || cmd.includes(LEGACY_CURSOR_ONBOARDING);
    };
    for (const legacyEvent of ["beforeShellExecution", "beforeMCPExecution", "preToolUse"]) {
      if (Array.isArray(chooks[legacyEvent])) {
        const kept = chooks[legacyEvent].filter((item) => !isOurCursorEntry(item));
        if (kept.length) chooks[legacyEvent] = kept;
        else delete chooks[legacyEvent];
      }
    }
    const setCursorHook = (eventName, sub, fallbackJson = "{}") => {
      const prior = Array.isArray(chooks[eventName]) ? chooks[eventName].filter((item) => !isOurCursorEntry(item)) : [];
      chooks[eventName] = [...prior, { command: hookShellCommand(frBin, sub, "cursor", fallbackJson) }];
    };
    setCursorHook("sessionStart", "session-start");
    setCursorHook("preCompact", "session-start");
    setCursorHook("beforeSubmitPrompt", "prompt-submit", "{\"continue\":true}");
    cursor.hooks = chooks;
    await writeJsonAtomic(cursorHooksPath, cursor);
    modified.push(cursorHooksPath);
  }

  // 4. Antigravity (~/.gemini/config/plugins/field-report/hooks.json + plugin.json)
  if (present.has("agy")) {
    const agyPluginDir = path.join(home, ".gemini", "config", "plugins", "field-report");
    agyHooksPath = path.join(agyPluginDir, "hooks.json");
    let agy = {};
    try { agy = JSON.parse(await readFile(agyHooksPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error(`Cannot parse ${agyHooksPath}: ${error.message}`); }
    if (!agy || typeof agy !== "object" || Array.isArray(agy)) agy = {};
    agy["field-report"] = {
      SessionStart: [{ type: "command", command: hookShellCommand(frBin, "session-start", "agy") }],
      PreInvocation: [{ type: "command", command: hookShellCommand(frBin, "prompt-submit", "agy") }]
    };
    await writeJsonAtomic(agyHooksPath, agy);
    modified.push(agyHooksPath);

    if (repoRoot) {
      const manifestSource = path.join(repoRoot, "plugin.json");
      const hasManifest = await access(manifestSource).then(() => true, () => false);
      if (hasManifest) {
        agyPluginJsonPath = path.join(agyPluginDir, "plugin.json");
        const manifest = JSON.parse(await readFile(manifestSource, "utf8"));
        await writeJsonAtomic(agyPluginJsonPath, manifest);
        modified.push(agyPluginJsonPath);
      }
    }
    // Remove any legacy Antigravity static rules/AGENTS.md inside our own plugin dir (R3).
    await rm(path.join(agyPluginDir, "rules"), { recursive: true, force: true }).catch(() => {});
  }

  // 5. Devin CLI (~/.config/devin/config.json): SessionStart + PostCompaction + UserPromptSubmit
  if (present.has("devin")) {
    const devinDir = path.join(home, ".config", "devin");
    devinConfigPath = path.join(devinDir, "config.json");
    let devin = {};
    let devinMode = 0o600;
    try {
      const existingInfo = await stat(devinConfigPath);
      devinMode = existingInfo.mode & 0o777;
      devin = JSON.parse(await readFile(devinConfigPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error(`Cannot parse ${devinConfigPath}: ${error.message}`);
    }
    if (!devin || typeof devin !== "object" || Array.isArray(devin)) devin = {};
    devin.hooks = buildGroupHooks(devin.hooks, frBin, [
      { eventName: "SessionStart", matcher: "", sub: "session-start" },
      { eventName: "PostCompaction", matcher: "", sub: "session-start" },
      { eventName: "UserPromptSubmit", matcher: "", sub: "prompt-submit" }
    ], "devin");
    await writeJsonAtomic(devinConfigPath, devin, { mode: devinMode });
    modified.push(devinConfigPath);
  }

  return {
    installedHosts: [...present],
    skipped,
    codexHooksPath,
    claudeSettingsPath,
    cursorHooksPath,
    agyHooksPath,
    agyPluginJsonPath,
    devinConfigPath,
    modified
  };
}

export function hasInstalledHostHooks(rawJson, kind) {
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson);
    if (kind === "agy") {
      const frHook = parsed?.["field-report"] || {};
      const serialized = JSON.stringify(frHook);
      return (
        Array.isArray(frHook.SessionStart) &&
        Array.isArray(frHook.PreInvocation) &&
        !frHook.PreToolUse &&
        serialized.includes("_hook session-start") &&
        serialized.includes("_hook prompt-submit") &&
        !serialized.includes("_hook pre-tool")
      );
    }
    const hooksObj = parsed?.hooks || {};
    const serialized = JSON.stringify(hooksObj);
    if (serialized.includes("_hook pre-tool")) return false;

    if (kind === "codex") {
      const hasStart = (hooksObj.SessionStart || []).some((g) => {
        const m = String(g?.matcher || "");
        return isOurHookGroup(g) && m.includes("startup") && m.includes("compact") && JSON.stringify(g).includes("_hook session-start");
      });
      const hasPrompt = (hooksObj.UserPromptSubmit || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook prompt-submit"));
      return hasStart && hasPrompt;
    }
    if (kind === "claude") {
      const hasStart = (hooksObj.SessionStart || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook session-start"));
      const hasPreCompact = (hooksObj.PreCompact || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook session-start"));
      const hasPrompt = (hooksObj.UserPromptSubmit || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook prompt-submit"));
      return hasStart && hasPreCompact && hasPrompt;
    }
    if (kind === "devin") {
      const hasStart = (hooksObj.SessionStart || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook session-start"));
      const hasPostCompact = (hooksObj.PostCompaction || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook session-start"));
      const hasPrompt = (hooksObj.UserPromptSubmit || []).some((g) => isOurHookGroup(g) && JSON.stringify(g).includes("_hook prompt-submit"));
      return hasStart && hasPostCompact && hasPrompt;
    }
    if (kind === "cursor") {
      const hasStart = (hooksObj.sessionStart || []).some((h) => String(h?.command || "").includes("_hook session-start"));
      const hasPreCompact = (hooksObj.preCompact || []).some((h) => String(h?.command || "").includes("_hook session-start"));
      const hasPrompt = (hooksObj.beforeSubmitPrompt || []).some((h) => String(h?.command || "").includes("_hook prompt-submit"));
      return hasStart && hasPreCompact && hasPrompt;
    }
    return false;
  } catch {
    return false;
  }
}

// Read-only check for fr doctor (R4): finds any Field Report hook entries in
// ~/.codex/hooks.json that lack a trusted_hash in ~/.codex/config.toml.
export function findUntrustedCodexHooks(codexHooksRaw, codexConfigTomlRaw, codexHooksPath) {
  if (!codexHooksRaw) return [];
  let parsed;
  try { parsed = JSON.parse(codexHooksRaw); } catch { return []; }
  const hooksObj = parsed?.hooks || {};
  const toml = String(codexConfigTomlRaw || "");
  const untrusted = [];

  const eventPairs = [
    ["SessionStart", "session_start"],
    ["UserPromptSubmit", "user_prompt_submit"]
  ];
  for (const [jsonEvent, snakeEvent] of eventPairs) {
    const groups = Array.isArray(hooksObj[jsonEvent]) ? hooksObj[jsonEvent] : [];
    groups.forEach((group, groupIdx) => {
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      inner.forEach((entry, hookIdx) => {
        if (!String(entry?.command || "").includes(HOOK_MARKER)) return;
        const suffix = `:${snakeEvent}:${groupIdx}:${hookIdx}`;
        const exactKey = `${codexHooksPath}${suffix}`;
        const escapedSuffix = suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const headerRe = new RegExp(`^\\[hooks\\.state\\."([^"]*${escapedSuffix})"\\]\\s*$`, "gm");
        let trusted = false;
        let match;
        while ((match = headerRe.exec(toml)) !== null) {
          const matchedKey = match[1];
          if (matchedKey !== exactKey && !matchedKey.endsWith(`/.codex/hooks.json${suffix}`)) continue;
          const rest = toml.slice(match.index + match[0].length);
          const nextSection = rest.search(/^\[/m);
          const body = nextSection >= 0 ? rest.slice(0, nextSection) : rest;
          const hasHash = /^\s*trusted_hash\s*=\s*"sha256:[0-9a-f]{64}"/m.test(body);
          const disabled = /^\s*enabled\s*=\s*false\b/m.test(body);
          if (hasHash && !disabled) {
            trusted = true;
            break;
          }
        }
        if (!trusted) untrusted.push(`${jsonEvent} (${exactKey})`);
      });
    });
  }
  return untrusted;
}
