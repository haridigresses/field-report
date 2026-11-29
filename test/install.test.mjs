import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  backupLegacyV2StateRoot,
  cleanupLegacyPreCommitHooks,
  detectInstalledHosts,
  detectShellRcFootguns,
  ensureZshenvPath,
  linkSkills,
  removeLegacyHostRules,
  removeLegacyOnboardingFiles,
  SKILL_NAMES,
  skillHostDirs
} from "../src/install.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");

test("R3 & L8: linkSkills installs the 4 canonical skills, removes legacy skills, refuses non-symlinks, and brr preserves 'not for a single PR'", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-install-skills-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const codexSkills = path.join(home, ".codex", "skills");
  await mkdir(codexSkills, { recursive: true });
  await symlink("/old/field-report/skills/repo-coordinator", path.join(codexSkills, "repo-coordinator"));

  const linked = await linkSkills(runtimeRoot, home);
  assert.equal(linked.length, skillHostDirs(home).length * SKILL_NAMES.length);
  assert.equal(skillHostDirs(home).length, 5);
  await assert.rejects(lstat(path.join(codexSkills, "repo-coordinator")));
  assert.equal(await readlink(path.join(codexSkills, "field-report")), path.join(runtimeRoot, "skills", "field-report"));

  // L3: scoped linkSkills only creates dirs for installed hosts
  const partialHome = await mkdtemp(path.join(os.tmpdir(), "fr-install-partial-skills-"));
  t.after(() => rm(partialHome, { recursive: true, force: true }));
  const partialLinked = await linkSkills(runtimeRoot, partialHome, { hosts: ["claude", "cursor"] });
  assert.equal(partialLinked.length, 2 * SKILL_NAMES.length);
  await assert.rejects(access(path.join(partialHome, ".codex")));
  await assert.rejects(access(path.join(partialHome, ".config", "devin")));

  // L8: brr YAML description explicitly keeps "not for a single PR"
  const brrSkill = await readFile(path.join(runtimeRoot, "skills", "brr", "SKILL.md"), "utf8");
  assert.match(brrSkill.split("---")[1], /not for a single PR/);

  // Non-symlink refuses overwrite on every host, including ~/.gemini/config/plugins/field-report/skills (P4)
  const nonLinkHome = await mkdtemp(path.join(os.tmpdir(), "fr-install-nonlink-"));
  t.after(() => rm(nonLinkHome, { recursive: true, force: true }));
  await mkdir(path.join(nonLinkHome, ".claude", "skills", "field-report"), { recursive: true });
  await assert.rejects(linkSkills(runtimeRoot, nonLinkHome), /Refusing to replace non-symlink/);

  const agyNonLinkHome = await mkdtemp(path.join(os.tmpdir(), "fr-install-agy-nonlink-"));
  t.after(() => rm(agyNonLinkHome, { recursive: true, force: true }));
  const realAgySkill = path.join(agyNonLinkHome, ".gemini", "config", "plugins", "field-report", "skills", "field-report");
  await mkdir(realAgySkill, { recursive: true });
  await writeFile(path.join(realAgySkill, "custom.md"), "do not delete\n");
  await assert.rejects(linkSkills(runtimeRoot, agyNonLinkHome), /Refusing to replace non-symlink/);
  assert.equal(await readFile(path.join(realAgySkill, "custom.md"), "utf8"), "do not delete\n");
});

test("R3 & L3: removeLegacyHostRules strips marker blocks plus bulleted/unbulleted onboarding lines, and removeLegacyOnboardingFiles cleans stale share files", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-clean-rules-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(home, ".claude", "CLAUDE.md"), [
    "<!-- field-report-host -->",
    "For repository delivery work, read `/Users/x/.local/share/field-report/host-onboarding.md` and follow the installed Field Report skill.",
    "<!-- /field-report-host -->",
    "- For repository delivery work, read `/Users/x/.local/share/field-report/host-onboarding.md`.",
    "",
    "## Standing user rule",
    "Keep my custom instructions intact."
  ].join("\n") + "\n");

  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(path.join(home, ".codex", "AGENTS.md"), [
    "# Global Codex Instructions",
    "",
    "For repository delivery work, read `/Users/x/.local/share/field-report/host-onboarding.md` and follow the installed Field Report skill for your role.",
    "- Keep my Context7 rules."
  ].join("\n") + "\n");

  const shareDir = path.join(home, ".local", "share", "field-report");
  await mkdir(shareDir, { recursive: true });
  await writeFile(path.join(shareDir, "host-onboarding.md"), "# Stale v2 onboarding\n");
  await writeFile(path.join(shareDir, "cursor-onboarding.py"), "print('stale')\n");
  const cursorRulesDir = path.join(home, ".cursor", "rules");
  await mkdir(cursorRulesDir, { recursive: true });
  await writeFile(path.join(cursorRulesDir, "field-report.mdc"), "legacy cursor rule\n");

  const edits = await removeLegacyHostRules(home);
  assert.equal(edits.length, 2);

  const claudeAfter = await readFile(path.join(home, ".claude", "CLAUDE.md"), "utf8");
  assert.doesNotMatch(claudeAfter, /field-report-host|host-onboarding\.md/);
  assert.match(claudeAfter, /## Standing user rule\nKeep my custom instructions intact\./);

  const codexAfter = await readFile(path.join(home, ".codex", "AGENTS.md"), "utf8");
  assert.doesNotMatch(codexAfter, /host-onboarding\.md/);
  assert.match(codexAfter, /- Keep my Context7 rules\./);

  const removedShare = await removeLegacyOnboardingFiles(home);
  assert.equal(removedShare.length, 3, "L3 & P5: removes host-onboarding.md, cursor-onboarding.py, and ~/.cursor/rules/field-report.mdc");
  await assert.rejects(access(shareDir));
  await assert.rejects(access(path.join(cursorRulesDir, "field-report.mdc")));
});

test("L1: cleanupLegacyPreCommitHooks removes FR-managed pre-commit hooks, restores .field-report-preserved, and leaves user hooks untouched", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-clean-hooks-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoManaged = path.join(root, "repo-managed");
  const repoPreserved = path.join(root, "repo-preserved");
  const repoUser = path.join(root, "repo-user");
  for (const r of [repoManaged, repoPreserved, repoUser]) await exec("git", ["init", "-b", "main", r]);

  // 1. Managed hook without preserved backup -> deleted
  const managedHook = path.join(repoManaged, ".git", "hooks", "pre-commit");
  await mkdir(path.dirname(managedHook), { recursive: true });
  await writeFile(managedHook, "#!/bin/sh\n# field-report-commit-gate:v4\nexec '/usr/local/bin/fr' gate checkout\n", { mode: 0o755 });

  // 2. Managed hook with .field-report-preserved -> restored
  const preservedHook = path.join(repoPreserved, ".git", "hooks", "pre-commit");
  await mkdir(path.dirname(preservedHook), { recursive: true });
  await writeFile(`${preservedHook}.field-report-preserved`, "#!/bin/sh\necho custom-lint\n", { mode: 0o755 });
  await writeFile(preservedHook, "#!/bin/sh\n# field-report-commit-gate:v4\nexec '/usr/local/bin/fr' gate checkout\n", { mode: 0o755 });

  // 3. Unmanaged user/husky hook -> left untouched
  const userHook = path.join(repoUser, ".git", "hooks", "pre-commit");
  await mkdir(path.dirname(userHook), { recursive: true });
  await writeFile(userHook, "#!/bin/sh\nnpx lint-staged\n", { mode: 0o755 });

  const actions = await cleanupLegacyPreCommitHooks([
    { id: "managed", repoPath: repoManaged },
    { id: "preserved", repoPath: repoPreserved },
    { id: "user", repoPath: repoUser }
  ]);
  assert.equal(actions.length, 2);
  await assert.rejects(access(managedHook));
  assert.equal(await readFile(preservedHook, "utf8"), "#!/bin/sh\necho custom-lint\n");
  await assert.rejects(access(`${preservedHook}.field-report-preserved`));
  assert.equal(await readFile(userHook, "utf8"), "#!/bin/sh\nnpx lint-staged\n");
});

test("R4: ensureZshenvPath adds ~/.local/bin and /opt/homebrew/bin idempotently without touching .zshrc", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-zshenv-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, ".zshenv"), "export BUN_INSTALL=\"$HOME/.bun\"\n");
  await writeFile(path.join(home, ".zshrc"), "alias claude='claude --system-prompt-file ~/.claude/rules.txt'\n");

  const first = await ensureZshenvPath(home, { platform: "darwin", homebrewBinExists: true });
  assert.equal(first.modified, true);
  assert.ok(first.addedLines.some((item) => item.text.includes("$HOME/.local/bin:/opt/homebrew/bin:$PATH")));

  const second = await ensureZshenvPath(home, { platform: "darwin", homebrewBinExists: true });
  assert.equal(second.modified, false);

  // .zshrc must remain completely untouched (R4)!
  assert.equal(await readFile(path.join(home, ".zshrc"), "utf8"), "alias claude='claude --system-prompt-file ~/.claude/rules.txt'\n");

  assert.equal(detectShellRcFootguns("alias claude='claude --system-prompt-file ~/.claude/rules.txt'\nalias gh='/opt/homebrew/bin/gh'\n").length, 1);
  assert.equal(detectShellRcFootguns("alias claude='command claude --append-system-prompt-file ~/.claude/rules.txt'\n").length, 0);
});

test("R4, L2 & C2: backupLegacyV2StateRoot moves v2 state aside and copies existing deduped projects/*.json into fresh state root", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-v2-cut-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const liveRepoA = path.join(dir, "repo-a");
  const wtRepoA = path.join(dir, "repo-a-wt");
  const liveRepoB = path.join(dir, "repo-b");
  await exec("git", ["init", "-b", "main", liveRepoA]);
  await exec("git", ["-C", liveRepoA, "config", "user.email", "t@e.com"]);
  await exec("git", ["-C", liveRepoA, "config", "user.name", "T"]);
  await writeFile(path.join(liveRepoA, "f.txt"), "1\n");
  await exec("git", ["-C", liveRepoA, "add", "f.txt"]);
  await exec("git", ["-C", liveRepoA, "commit", "-m", "init"]);
  await exec("git", ["-C", liveRepoA, "worktree", "add", "-b", "feat/wt", wtRepoA]);
  await exec("git", ["init", "-b", "main", liveRepoB]);

  const stateRoot = path.join(dir, "field-report");
  await mkdir(path.join(stateRoot, "workstreams"), { recursive: true });
  await mkdir(path.join(stateRoot, "projects"), { recursive: true });
  await writeFile(path.join(stateRoot, "config.json"), JSON.stringify({ schemaVersion: 2 }));

  // Newer entry for repoA, older duplicate worktree entry for repoA, valid repoB, and missing repoGone
  await writeFile(path.join(stateRoot, "projects", "alpha.json"), JSON.stringify({
    id: "alpha", label: "Alpha", repoPath: liveRepoA, updatedAt: "2026-11-28T10:00:00Z"
  }));
  await writeFile(path.join(stateRoot, "projects", "alpha-dup.json"), JSON.stringify({
    id: "alpha-dup", label: "Alpha Dup", repoPath: wtRepoA, updatedAt: "2026-11-20T10:00:00Z"
  }));
  await writeFile(path.join(stateRoot, "projects", "beta.json"), JSON.stringify({
    id: "beta", label: "Beta", repoPath: liveRepoB, todos: { service: "linear", reference: "ENG" }, updatedAt: "2026-11-27T10:00:00Z"
  }));
  await writeFile(path.join(stateRoot, "projects", "gone.json"), JSON.stringify({
    id: "gone", label: "Gone", repoPath: path.join(dir, "does-not-exist"), updatedAt: "2026-11-29T10:00:00Z"
  }));

  const moved = await backupLegacyV2StateRoot(stateRoot, { now: new Date("2026-11-29T12:00:00Z") });
  assert.equal(moved.moved, true);
  assert.equal(moved.to, path.join(dir, "field-report-v2-backup-20261129"));
  assert.deepEqual(moved.copiedProjects.sort(), ["alpha", "beta"]);
  assert.equal(moved.skippedProjects.length, 2);
  assert.equal(JSON.parse(await readFile(path.join(moved.to, "config.json"), "utf8")).schemaVersion, 2);

  const alphaRestored = JSON.parse(await readFile(path.join(stateRoot, "projects", "alpha.json"), "utf8"));
  assert.equal(alphaRestored.repoPath, liveRepoA);
  await assert.rejects(access(path.join(stateRoot, "projects", "alpha-dup.json")));
  await assert.rejects(access(path.join(stateRoot, "projects", "gone.json")));

  // Also verify detectInstalledHosts checks both directories and PATH binaries, and ignores bare ~/.gemini without config/antigravity
  const hostHome = path.join(dir, "host-home");
  await mkdir(path.join(hostHome, ".claude"), { recursive: true });
  await mkdir(path.join(hostHome, ".gemini"), { recursive: true });
  await mkdir(path.join(hostHome, ".local", "bin"), { recursive: true });
  await writeFile(path.join(hostHome, ".local", "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual((await detectInstalledHosts(hostHome)).sort(), ["claude", "codex"]);
});
