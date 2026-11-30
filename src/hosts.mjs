import { access, constants } from "node:fs/promises";
import path from "node:path";

// The one table of agent hosts. Install, uninstall and doctor all read it.
// shape says how a SessionStart entry sits in the host's hook file:
//   nested: { hooks: { SessionStart: [{ matcher?, hooks: [{ type, command }] }] } }
//   flat:   { version: 1, hooks: { sessionStart: [{ command }] } }
//   plugin: { "field-report": { SessionStart: [{ type, command }] } }, in a plugin folder with a manifest
// Install links skills and adds an entry only for hosts that are present.
export const HOSTS = [
  { id: "codex", binary: "codex", dirs: [".codex"], skills: ".codex/skills", hookFile: ".codex/hooks.json", shape: "nested", event: "SessionStart", matcher: "startup|clear|compact" },
  { id: "claude", binary: "claude", dirs: [".claude"], skills: ".claude/skills", hookFile: ".claude/settings.json", shape: "nested", event: "SessionStart" },
  { id: "cursor", binary: "cursor-agent", dirs: [".cursor"], skills: ".cursor/skills", hookFile: ".cursor/hooks.json", shape: "flat", event: "sessionStart" },
  { id: "devin", binary: "devin", dirs: [".config/devin"], skills: ".config/devin/skills", hookFile: ".config/devin/config.json", shape: "nested", event: "SessionStart" },
  { id: "agy", binary: "agy", dirs: [".gemini/config", ".gemini/antigravity"], skills: ".gemini/config/plugins/field-report/skills", hookFile: ".gemini/config/plugins/field-report/hooks.json", shape: "plugin", event: "SessionStart", manifest: ".gemini/config/plugins/field-report/plugin.json" }
];

export const SKILL_NAMES = ["field-report", "brr", "fr-grill-me", "fr-ask-questions"];
export const AGY_MANIFEST = { name: "field-report", displayName: "Field Report", description: "Field Report skills and its SessionStart line." };

// Uninstall and doctor find our entries by their exact command: a program
// named fr, by path, running hook session-start. Not from a manifest.
const OUR_COMMAND = /^(?:"[^"]*\/fr"|'[^']*\/fr'|(?:[^\s"']*\/)?fr) hook session-start$/;
export const isOurCommand = (command) => OUR_COMMAND.test(String(command || "").trim());

export function hookCommand(frBin) {
  const bin = /^[\w./-]+$/.test(frBin) ? frBin : JSON.stringify(frBin);
  return `${bin} hook session-start`;
}

const exists = (file) => access(file).then(() => true, () => false);

// A host is present when its CLI is on PATH or its config folder exists.
export async function detectInstalledHosts(home, env = process.env) {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const present = [];
  for (const host of HOSTS) {
    if ((await Promise.all(host.dirs.map((dir) => exists(path.join(home, dir))))).some(Boolean)) { present.push(host.id); continue; }
    for (const dir of dirs) {
      if (await access(path.join(dir, host.binary), constants.X_OK).then(() => true, () => false)) { present.push(host.id); break; }
    }
  }
  return present;
}

function container(root, host, create) {
  if (host.shape === "plugin") {
    if (create && (typeof root["field-report"] !== "object" || !root["field-report"])) root["field-report"] = {};
    return root["field-report"];
  }
  if (create && host.shape === "flat" && !root.version) root.version = 1;
  if (create && (typeof root.hooks !== "object" || !root.hooks)) root.hooks = {};
  return root.hooks;
}

const commandsOf = (entry) => (Array.isArray(entry?.hooks) ? entry.hooks.map((hook) => hook?.command) : [entry?.command]);

export function hasOurEntry(root, host) {
  const list = container(root || {}, host, false)?.[host.event];
  return Array.isArray(list) && list.some((entry) => commandsOf(entry).some(isOurCommand));
}

// Removes our commands from a parsed hook file in place and returns how many.
// In a nested group only our inner hook goes; the group goes once it is
// empty. Containers left empty are dropped, so an emptied file reads as {}.
export function removeOurEntries(root, host) {
  const hooks = container(root, host, false);
  const list = hooks?.[host.event];
  if (!Array.isArray(list)) return 0;
  let removed = 0;
  const kept = [];
  for (const entry of list) {
    if (Array.isArray(entry?.hooks)) {
      const inner = entry.hooks.filter((hook) => !isOurCommand(hook?.command));
      removed += entry.hooks.length - inner.length;
      if (inner.length) kept.push(inner.length === entry.hooks.length ? entry : { ...entry, hooks: inner });
      else if (!entry.hooks.length) kept.push(entry);
    } else if (isOurCommand(entry?.command)) removed += 1;
    else kept.push(entry);
  }
  if (kept.length) hooks[host.event] = kept; else delete hooks[host.event];
  if (!Object.keys(hooks).length) {
    delete root[host.shape === "plugin" ? "field-report" : "hooks"];
    if (host.shape === "flat" && Object.keys(root).length === 1 && root.version === 1) delete root.version;
  }
  return removed;
}

// Replaces any earlier entry of ours with one that runs frBin.
export function addOurEntry(root, host, frBin) {
  removeOurEntries(root, host);
  const hooks = container(root, host, true);
  const command = hookCommand(frBin);
  const entry = host.shape === "flat" ? { command }
    : host.shape === "plugin" ? { type: "command", command }
    : { ...(host.matcher ? { matcher: host.matcher } : {}), hooks: [{ type: "command", command }] };
  hooks[host.event] = [...(Array.isArray(hooks[host.event]) ? hooks[host.event] : []), entry];
  return root;
}

// The hook payload tells which host is asking, so the entry needs no flag.
export function sessionStartOutput(payload, line) {
  if (Array.isArray(payload.workspacePaths) || payload.hookEventName) return { injectSteps: [{ systemMessage: { systemMessage: line } }] };
  if (Array.isArray(payload.workspace_roots) || payload.hook_event_name === "sessionStart") return { additional_context: line };
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: line } };
}

// The payload's directories; the process cwd only when it names none.
export function payloadDirs(payload, cwd) {
  const dirs = [payload.cwd, ...(Array.isArray(payload.workspace_roots) ? payload.workspace_roots : []), ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])]
    .filter((dir) => typeof dir === "string" && dir.trim());
  return dirs.length ? dirs : [cwd];
}
