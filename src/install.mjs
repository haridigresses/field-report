import { execFile } from "node:child_process";
import { access, constants, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gitCommonDir } from "./repository.mjs";
import { normalizePlans, normalizeTodos } from "./store.mjs";

const exec = promisify(execFile);

export const SKILL_NAMES = ["field-report", "brr", "fr-grill-me", "fr-ask-questions"];
export const REMOVED_SKILL_NAMES = ["repo-coordinator", "workstream-orchestrator"];

export const HOST_MARKER_START = "<!-- field-report-host -->";
export const HOST_MARKER_END = "<!-- /field-report-host -->";
export const PATH_MARKER = "# field-report-path";
export const SHELL_RC_FILES = [".zshrc", ".zprofile", ".bashrc", ".bash_profile"];

const LEGACY_ONBOARDING_LINE_RE = /^\s*(?:-\s*)?For repository delivery work, read [^\n]*field-report\/host-onboarding\.md[^\n]*\n?/gm;

export const HOST_SPECS = [
  { id: "codex", binary: "codex", rootDir: (home) => path.join(home, ".codex"), skillsDir: (home) => path.join(home, ".codex", "skills") },
  { id: "claude", binary: "claude", rootDir: (home) => path.join(home, ".claude"), skillsDir: (home) => path.join(home, ".claude", "skills") },
  { id: "cursor", binary: "cursor-agent", rootDir: (home) => path.join(home, ".cursor"), skillsDir: (home) => path.join(home, ".cursor", "skills") },
  { id: "devin", binary: "devin", rootDir: (home) => path.join(home, ".config", "devin"), skillsDir: (home) => path.join(home, ".config", "devin", "skills") },
  { id: "agy", binary: "agy", rootDir: (home) => path.join(home, ".gemini"), skillsDir: (home) => path.join(home, ".gemini", "config", "plugins", "field-report", "skills") }
];

export function skillHostDirs(home = os.homedir(), hosts = null) {
  const allowed = hosts ? new Set(hosts) : null;
  return HOST_SPECS
    .filter((spec) => !allowed || allowed.has(spec.id))
    .map((spec) => spec.skillsDir(home));
}

async function executableInPath(binary, searchPath) {
  const dirs = String(searchPath || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      await access(path.join(dir, binary), constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

// Detects which of the 5 supported hosts are actually installed/present on the
// machine so install never creates empty config directories for absent hosts (L3).
export async function detectInstalledHosts(home = os.homedir(), { env = null } = {}) {
  const realHome = path.resolve(os.homedir());
  const resolvedHome = path.resolve(home);
  const searchPath = env != null
    ? String(env.PATH || "")
    : !process.env.FIELD_REPORT_HOME && resolvedHome === realHome
      ? [process.env.PATH, path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(path.delimiter)
      : path.join(home, ".local", "bin");

  const installed = [];
  for (const spec of HOST_SPECS) {
    const dirPresent = await access(spec.rootDir(home)).then(() => true, () => false);
    if (dirPresent || await executableInPath(spec.binary, searchPath)) {
      installed.push(spec.id);
    }
  }
  return installed;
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

export async function linkSkills(repoRoot, home = os.homedir(), { hosts = null } = {}) {
  const ownPluginSkillsDir = path.join(home, ".gemini", "config", "plugins", "field-report", "skills");
  const destinations = [];
  for (const host of skillHostDirs(home, hosts)) {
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

// Removes legacy Field Report marker blocks and onboarding lines (bulleted or
// unbulleted) from ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md while leaving all
// other user content untouched (R3, L3).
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
  return edits;
}

// Removes stale ~/.local/share/field-report/host-onboarding.md and
// cursor-onboarding.py on install (L3).
export async function removeLegacyOnboardingFiles(home = os.homedir()) {
  const shareDir = path.join(home, ".local", "share", "field-report");
  const removed = [];
  for (const name of ["host-onboarding.md", "cursor-onboarding.py"]) {
    const target = path.join(shareDir, name);
    const exists = await access(target).then(() => true, () => false);
    if (!exists) continue;
    await rm(target, { force: true });
    removed.push(target);
  }
  try {
    const remaining = await readdir(shareDir);
    if (remaining.length === 0) await rm(shareDir, { recursive: true, force: true });
  } catch {}
  return removed;
}

export function isManagedPreCommitHook(text) {
  return Boolean(text) && /field-report-(?:commit-gate|managed-pre-commit):/.test(text);
}

// Removes FR-managed .git/hooks/pre-commit files in registered repositories and
// restores .field-report-preserved if present (L1, matching 1c0de7a:bin/fr.mjs:496-498).
export async function cleanupLegacyPreCommitHooks(projects = []) {
  const actions = [];
  const seenHooks = new Set();
  for (const project of projects || []) {
    if (!project?.repoPath) continue;
    let hook;
    try {
      hook = (await exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"], { cwd: project.repoPath, timeout: 10_000 })).stdout.trim();
    } catch {
      continue;
    }
    if (!hook || seenHooks.has(hook)) continue;
    seenHooks.add(hook);

    let existing = null;
    try { existing = await readFile(hook, "utf8"); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!isManagedPreCommitHook(existing)) continue;

    const preserved = `${hook}.field-report-preserved`;
    let action = "removed Field Report pre-commit hook";
    try {
      await rename(preserved, hook);
      action = "removed Field Report pre-commit hook and restored .field-report-preserved";
    } catch (error) {
      if (error.code === "ENOENT") await rm(hook, { force: true });
      else throw error;
    }
    actions.push({ projectId: project.id, hook, action });
  }
  return actions;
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

// Hard cut for legacy v2 state root (R4, L2, C2): if stateRoot contains v2
// workstream state, move it aside to <stateRoot>-v2-backup-<YYYYMMDD> and copy
// existing projects/*.json whose repoPath exists on disk into the fresh state
// root (deduping duplicate repoPath / common git dir entries).
export async function backupLegacyV2StateRoot(stateRoot, { now = new Date() } = {}) {
  const resolved = path.resolve(stateRoot);
  const existsRoot = await access(resolved).then(() => true, () => false);
  if (!existsRoot) return { moved: false, from: resolved, to: null, copiedProjects: [], skippedProjects: [] };

  const hasWorkstreamsDir = await access(path.join(resolved, "workstreams")).then(() => true, () => false);
  if (!hasWorkstreamsDir) {
    return { moved: false, from: resolved, to: null, copiedProjects: [], skippedProjects: [] };
  }

  const stamp = formatDateStamp(now);
  let candidate = `${resolved}-v2-backup-${stamp}`;
  let suffix = 2;
  while (await access(candidate).then(() => true, () => false)) {
    candidate = `${resolved}-v2-backup-${stamp}-${suffix}`;
    suffix += 1;
  }
  await rename(resolved, candidate);

  const copiedProjects = [];
  const skippedProjects = [];
  let projectFiles = [];
  try {
    projectFiles = (await readdir(path.join(candidate, "projects"))).filter((name) => name.endsWith(".json")).sort();
  } catch {}

  const parsedEntries = [];
  for (const file of projectFiles) {
    const full = path.join(candidate, "projects", file);
    try {
      const raw = JSON.parse(await readFile(full, "utf8"));
      if (!raw?.id || !raw?.repoPath || !/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/.test(String(raw.id).toLowerCase())) {
        skippedProjects.push({ id: raw?.id || file, reason: "invalid project record" });
        continue;
      }
      parsedEntries.push({ file, raw });
    } catch {
      skippedProjects.push({ id: file, reason: "unreadable JSON" });
    }
  }

  // Prefer the most recently updated entry when deduping duplicate repos (C2).
  parsedEntries.sort((a, b) => String(b.raw.updatedAt || "").localeCompare(String(a.raw.updatedAt || "")) || a.file.localeCompare(b.file));

  const seenIds = new Set();
  const seenRepoPaths = new Map();
  const seenCommonDirs = new Map();
  for (const { raw } of parsedEntries) {
    const pid = String(raw.id).toLowerCase();
    if (seenIds.has(pid)) continue;
    const repoPath = path.resolve(String(raw.repoPath));
    const repoExists = await access(repoPath).then(() => true, () => false);
    if (!repoExists) {
      skippedProjects.push({ id: pid, reason: `repoPath missing on disk (${repoPath})` });
      continue;
    }
    const commonDir = await gitCommonDir(repoPath);
    const dupOwner = seenRepoPaths.get(repoPath) || (commonDir ? seenCommonDirs.get(commonDir) : null);
    if (dupOwner) {
      skippedProjects.push({ id: pid, reason: `duplicate repository already registered under '${dupOwner}'` });
      continue;
    }

    let todos;
    let plans;
    try { todos = normalizeTodos(raw.todos); } catch { todos = normalizeTodos(null); }
    try { plans = normalizePlans(raw.plans); } catch { plans = normalizePlans(null); }

    const migrated = {
      schemaVersion: 3,
      revision: (Number(raw.revision) || 0) + 1,
      id: pid,
      label: String(raw.label || pid).trim() || pid,
      repoPath,
      ...(commonDir ? { commonDir } : {}),
      githubRepo: raw.githubRepo && String(raw.githubRepo).trim() ? String(raw.githubRepo).trim() : null,
      baseBranch: raw.baseBranch && String(raw.baseBranch).trim() ? String(raw.baseBranch).trim() : "main",
      todos,
      plans,
      updatedAt: new Date().toISOString()
    };

    const destDir = path.join(resolved, "projects");
    await mkdir(destDir, { recursive: true });
    const targetFile = path.join(destDir, `${pid}.json`);
    const tempFile = `${targetFile}.${process.pid}.next`;
    await writeFile(tempFile, `${JSON.stringify(migrated, null, 2)}\n`, { mode: 0o600 });
    await rename(tempFile, targetFile);

    seenIds.add(pid);
    seenRepoPaths.set(repoPath, pid);
    if (commonDir) seenCommonDirs.set(commonDir, pid);
    copiedProjects.push(pid);
  }

  return { moved: true, from: resolved, to: candidate, copiedProjects, skippedProjects };
}
