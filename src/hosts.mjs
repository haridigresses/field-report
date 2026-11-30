import { access, constants, readdir } from "node:fs/promises";
import path from "node:path";

// The one table of agent hosts. Install, uninstall and doctor all read it.
// shape says how a SessionStart entry sits in the host's hook file:
//   nested: { hooks: { SessionStart: [{ matcher?, hooks: [{ type, command }] }] } }
//   flat:   { version: 1, hooks: { sessionStart: [{ command }] } }
//   plugin: { "field-report": { SessionStart: [{ type, command }] } }, in a plugin folder with a manifest
// Skills are linked into codex, claude and cursor always, and into the others
// only when the host is present.
export const HOSTS = [
  { id: "codex", binary: "codex", dirs: [".codex"], skills: ".codex/skills", always: true, hookFile: ".codex/hooks.json", shape: "nested", event: "SessionStart", matcher: "startup|clear|compact" },
  { id: "claude", binary: "claude", dirs: [".claude"], skills: ".claude/skills", always: true, hookFile: ".claude/settings.json", shape: "nested", event: "SessionStart" },
  { id: "cursor", binary: "cursor-agent", dirs: [".cursor"], skills: ".cursor/skills", always: true, hookFile: ".cursor/hooks.json", shape: "flat", event: "sessionStart" },
  { id: "devin", binary: "devin", dirs: [".config/devin"], skills: ".config/devin/skills", hookFile: ".config/devin/config.json", shape: "nested", event: "SessionStart" },
  { id: "agy", binary: "agy", dirs: [".gemini/config", ".gemini/antigravity"], skills: ".gemini/config/plugins/field-report/skills", hookFile: ".gemini/config/plugins/field-report/hooks.json", shape: "plugin", event: "SessionStart", manifest: ".gemini/config/plugins/field-report/plugin.json" }
];

export const SKILL_NAMES = ["field-report", "brr", "fr-grill-me", "fr-ask-questions"];
export const AGY_MANIFEST = { name: "field-report", displayName: "Field Report", description: "Field Report skills and its SessionStart line." };

// Uninstall and doctor find our entries by this marker, not from a manifest.
export const isOurCommand = (command) => /\bfr["']? hook\b/.test(String(command || ""));

export function hookCommand(frBin) {
  const bin = /^[\w./-]+$/.test(frBin) ? frBin : JSON.stringify(frBin);
  return `${bin} hook session-start`;
}

// A host's folder counts only for what it holds besides the skills folder
// install itself creates there.
async function hostFolderInUse(home, host, dir) {
  const root = path.join(home, dir);
  const ours = path.relative(root, path.join(home, host.skills)).split(path.sep)[0];
  return (await readdir(root).catch(() => [])).some((name) => name !== ours);
}

// A host is present when its CLI is on PATH or its config folder is in use.
export async function detectInstalledHosts(home, env = process.env) {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const present = [];
  for (const host of HOSTS) {
    if ((await Promise.all(host.dirs.map((dir) => hostFolderInUse(home, host, dir)))).some(Boolean)) { present.push(host.id); continue; }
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

// Removes our entries from a parsed hook file in place; returns how many.
export function removeOurEntries(root, host) {
  const hooks = container(root, host, false);
  const list = hooks?.[host.event];
  if (!Array.isArray(list)) return 0;
  const kept = list.filter((entry) => !commandsOf(entry).some(isOurCommand));
  if (kept.length) hooks[host.event] = kept; else delete hooks[host.event];
  return list.length - kept.length;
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

export function payloadDirs(payload, cwd) {
  return [payload.cwd, ...(Array.isArray(payload.workspace_roots) ? payload.workspace_roots : []), ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []), cwd]
    .filter((dir) => typeof dir === "string" && dir.trim());
}
