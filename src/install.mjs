import { access, lstat, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SKILL_NAMES = ["field-report", "brr", "fr-grill-me", "fr-ask-questions"];
export const REMOVED_SKILL_NAMES = ["repo-coordinator", "workstream-orchestrator"];

export const HOST_MARKER_START = "<!-- field-report-host -->";
export const HOST_MARKER_END = "<!-- /field-report-host -->";
export const PATH_MARKER = "# field-report-path";
export const SHELL_RC_FILES = [".zshrc", ".zprofile", ".bashrc", ".bash_profile"];

const LEGACY_ONBOARDING_LINE_RE = /^-\s*For repository delivery work, read [^\n]*field-report\/host-onboarding\.md[^\n]*\n?/gm;

export function skillHostDirs(home = os.homedir()) {
  return [
    path.join(home, ".codex", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".cursor", "skills"),
    path.join(home, ".config", "devin", "skills"),
    path.join(home, ".gemini", "config", "plugins", "field-report", "skills")
  ];
}

async function writeTextThroughSymlink(file, content, mode) {
  await mkdir(path.dirname(file), { recursive: true });
  let target = file;
  let preservedMode = mode;
  try {
    target = await realpath(file);
    if (preservedMode == null) {
      const info = await lstat(target);
      preservedMode = info.mode & 0o777;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${target}.${process.pid}.next`;
  await writeFile(temporary, content, preservedMode != null ? { mode: preservedMode } : undefined);
  await rename(temporary, target);
}

export async function linkSkills(repoRoot, home = os.homedir()) {
  const ownPluginSkillsDir = path.join(home, ".gemini", "config", "plugins", "field-report", "skills");
  const destinations = [];
  for (const host of skillHostDirs(home)) {
    const isOwnPlugin = path.resolve(host) === path.resolve(ownPluginSkillsDir);
    for (const removed of REMOVED_SKILL_NAMES) {
      const stale = path.join(host, removed);
      try {
        const currentStat = await lstat(stale);
        if (currentStat.isSymbolicLink()) {
          const target = await readlink(stale);
          if (target.includes("field-report")) await rm(stale, { force: true });
        } else if (isOwnPlugin) {
          await rm(stale, { recursive: true, force: true });
        }
      } catch {}
    }
    for (const name of SKILL_NAMES) {
      const skill = path.join(host, name);
      try {
        const current = await lstat(skill);
        if (!current.isSymbolicLink()) {
          if (isOwnPlugin) await rm(skill, { recursive: true, force: true });
          else throw new Error(`Refusing to replace non-symlink skill path: ${skill}`);
        }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      destinations.push(skill);
    }
  }
  const linked = [];
  for (const skill of destinations) {
    await mkdir(path.dirname(skill), { recursive: true });
    const temporary = `${skill}.${process.pid}.next`;
    await symlink(path.join(repoRoot, "skills", path.basename(skill)), temporary);
    await rename(temporary, skill);
    linked.push(skill);
  }
  return linked;
}

export function hasLegacyHostRuleBlock(rawText) {
  const text = String(rawText || "");
  if (text.includes(HOST_MARKER_START) && text.includes(HOST_MARKER_END)) return true;
  LEGACY_ONBOARDING_LINE_RE.lastIndex = 0;
  return LEGACY_ONBOARDING_LINE_RE.test(text);
}

export function stripLegacyHostRuleBlock(existingText) {
  let current = String(existingText || "");
  const removedSnippets = [];

  while (true) {
    const start = current.indexOf(HOST_MARKER_START);
    const endIdx = current.indexOf(HOST_MARKER_END);
    if (start < 0 || endIdx <= start) break;
    const end = endIdx + HOST_MARKER_END.length;
    removedSnippets.push(current.slice(start, end).trim());
    const before = current.slice(0, start);
    const after = current.slice(end).replace(/^\r?\n/, "");
    current = `${before}${after}`;
  }

  LEGACY_ONBOARDING_LINE_RE.lastIndex = 0;
  current = current.replace(LEGACY_ONBOARDING_LINE_RE, (matched) => {
    removedSnippets.push(matched.trim());
    return "";
  });

  current = current.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
  return { text: current, changed: removedSnippets.length > 0, removedSnippets };
}

// Removes legacy Field Report marker blocks from ~/.claude/CLAUDE.md and
// ~/.codex/AGENTS.md while leaving all other user content untouched (R3).
// Also removes legacy managed ~/.cursor/rules/field-report.mdc if present.
export async function removeLegacyHostRules(home = os.homedir()) {
  const edits = [];
  for (const rel of [path.join(".claude", "CLAUDE.md"), path.join(".codex", "AGENTS.md")]) {
    const file = path.join(home, rel);
    let raw;
    try { raw = await readFile(file, "utf8"); } catch { continue; }
    const stripped = stripLegacyHostRuleBlock(raw);
    if (!stripped.changed) continue;
    await writeTextThroughSymlink(file, stripped.text);
    edits.push({
      file,
      action: "removed legacy Field Report rule block",
      lines: stripped.removedSnippets
    });
  }

  const cursorMdc = path.join(home, ".cursor", "rules", "field-report.mdc");
  try {
    const mdcText = await readFile(cursorMdc, "utf8");
    if (mdcText.includes("field-report-onboarding:")) {
      await rm(cursorMdc, { force: true });
      edits.push({ file: cursorMdc, action: "deleted legacy static Cursor rule file", lines: ["field-report.mdc"] });
    }
  } catch {}

  return edits;
}

function activeNonCommentLines(text) {
  return String(text || "")
    .split("\n")
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .filter(({ line }) => !/^\s*#/.test(line));
}

export function zshenvHasDir(rawText, dirKind, home = os.homedir()) {
  const active = activeNonCommentLines(rawText).map((item) => item.line).join("\n");
  if (!/\bPATH\b|\bpath\b/.test(active)) return false;
  if (dirKind === "local-bin") {
    return /(?:\$HOME|~)\/\.local\/bin\b/.test(active) || active.includes(path.join(home, ".local", "bin"));
  }
  if (dirKind === "homebrew-bin") {
    return /\/opt\/homebrew\/bin\b/.test(active);
  }
  return false;
}

// Ensures ~/.local/bin (and /opt/homebrew/bin on macOS if present) are on PATH
// in ~/.zshenv so non-interactive GUI agent shells resolve fr and gh (R4).
// Never modifies .zshrc, .zprofile, .bashrc, or .bash_profile.
export async function ensureZshenvPath(home = os.homedir(), { platform = process.platform, homebrewBinExists = null } = {}) {
  const zshenvPath = path.join(home, ".zshenv");
  let existing = "";
  try { existing = await readFile(zshenvPath, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  const hasHomebrew = platform === "darwin" && (
    homebrewBinExists != null
      ? Boolean(homebrewBinExists)
      : await access("/opt/homebrew/bin").then(() => true, () => false)
  );

  const missingEntries = [];
  if (!zshenvHasDir(existing, "local-bin", home)) missingEntries.push("$HOME/.local/bin");
  if (hasHomebrew && !zshenvHasDir(existing, "homebrew-bin", home)) missingEntries.push("/opt/homebrew/bin");

  if (!missingEntries.length) {
    return { modified: false, file: zshenvPath, addedLines: [] };
  }

  const exportLine = `export PATH="${missingEntries.join(":")}:$PATH"`;
  const lines = existing ? existing.replace(/\n$/, "").split("\n") : [];
  const markerIdx = lines.findIndex((line) => line.trim() === PATH_MARKER);

  let updatedLines;
  let addedLines;
  if (markerIdx >= 0 && markerIdx + 1 < lines.length && /^\s*export\s+PATH=/.test(lines[markerIdx + 1])) {
    const wanted = ["$HOME/.local/bin", ...(hasHomebrew ? ["/opt/homebrew/bin"] : [])];
    const mergedLine = `export PATH="${wanted.join(":")}:$PATH"`;
    updatedLines = [...lines];
    updatedLines[markerIdx + 1] = mergedLine;
    addedLines = [{ lineNumber: markerIdx + 2, text: mergedLine }];
  } else {
    const baseLine = lines.length + (lines.length ? 1 : 0);
    updatedLines = [...lines, ...(lines.length ? [""] : []), PATH_MARKER, exportLine];
    addedLines = [
      { lineNumber: baseLine + 1, text: PATH_MARKER },
      { lineNumber: baseLine + 2, text: exportLine }
    ];
  }

  await writeTextThroughSymlink(zshenvPath, `${updatedLines.join("\n")}\n`);
  return { modified: true, file: zshenvPath, addedLines };
}

// Read-only audit for fr doctor (R4): warns if a shell rc file aliases/invokes
// claude with --system-prompt-file (without --append-system-prompt-file).
export function detectShellRcFootguns(rawText) {
  const issues = [];
  const lines = String(rawText || "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    if (/\bclaude\b/.test(line) && /(?<!append-)--system-prompt(?:-file)?\b/.test(line)) {
      issues.push({
        line: i + 1,
        kind: "claude-system-prompt-override",
        detail: "invokes/aliases 'claude' with --system-prompt/-file (wipes Claude Code's built-in skill & tool system prompt); use --append-system-prompt-file"
      });
    }
  }
  return issues;
}

function formatDateStamp(date = new Date()) {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

// Hard cut for legacy v2 state root (R4): if stateRoot contains v2 workstream
// state, move it aside to <stateRoot>-v2-backup-<YYYYMMDD> before init.
export async function backupLegacyV2StateRoot(stateRoot, { now = new Date() } = {}) {
  const resolved = path.resolve(stateRoot);
  const existsRoot = await access(resolved).then(() => true, () => false);
  if (!existsRoot) return { moved: false, from: resolved, to: null };

  const hasWorkstreamsDir = await access(path.join(resolved, "workstreams")).then(() => true, () => false);
  let isSchemaV2 = false;
  try {
    const cfg = JSON.parse(await readFile(path.join(resolved, "config.json"), "utf8"));
    if (cfg?.schemaVersion != null && Number(cfg.schemaVersion) < 3) isSchemaV2 = true;
  } catch {}

  if (!hasWorkstreamsDir && !isSchemaV2) {
    return { moved: false, from: resolved, to: null };
  }

  const stamp = formatDateStamp(now);
  let candidate = `${resolved}-v2-backup-${stamp}`;
  let suffix = 2;
  while (await access(candidate).then(() => true, () => false)) {
    candidate = `${resolved}-v2-backup-${stamp}-${suffix}`;
    suffix += 1;
  }
  await rename(resolved, candidate);
  return { moved: true, from: resolved, to: candidate };
}
