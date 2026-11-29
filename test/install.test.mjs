import assert from "node:assert/strict";
import { access, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  backupLegacyV2StateRoot,
  detectShellRcFootguns,
  ensureZshenvPath,
  linkSkills,
  removeLegacyHostRules,
  SKILL_NAMES,
  skillHostDirs
} from "../src/install.mjs";

const runtimeRoot = path.resolve(".");

test("R3: linkSkills installs the 4 canonical skills across all 5 hosts, removes legacy skills, and refuses non-symlinks", async (t) => {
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

  // Non-symlink outside own plugin dir refuses overwrite
  const nonLinkHome = await mkdtemp(path.join(os.tmpdir(), "fr-install-nonlink-"));
  t.after(() => rm(nonLinkHome, { recursive: true, force: true }));
  await mkdir(path.join(nonLinkHome, ".claude", "skills", "field-report"), { recursive: true });
  await assert.rejects(linkSkills(runtimeRoot, nonLinkHome), /Refusing to replace non-symlink/);
});

test("R3: removeLegacyHostRules strips legacy FR marker blocks from CLAUDE.md and AGENTS.md while leaving user content untouched", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-clean-rules-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(home, ".claude", "CLAUDE.md"), [
    "<!-- field-report-host -->",
    "For repository delivery work, read `/Users/x/.local/share/field-report/host-onboarding.md` and follow the installed Field Report skill.",
    "<!-- /field-report-host -->",
    "",
    "## Standing user rule",
    "Keep my custom instructions intact."
  ].join("\n") + "\n");

  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(path.join(home, ".codex", "AGENTS.md"), [
    "# Global Codex Instructions",
    "",
    "- For repository delivery work, read `/Users/x/.local/share/field-report/host-onboarding.md` and follow the installed Field Report skill for your role.",
    "- Keep my Context7 rules."
  ].join("\n") + "\n");

  const edits = await removeLegacyHostRules(home);
  assert.equal(edits.length, 2);

  const claudeAfter = await readFile(path.join(home, ".claude", "CLAUDE.md"), "utf8");
  assert.doesNotMatch(claudeAfter, /field-report-host|host-onboarding\.md/);
  assert.match(claudeAfter, /## Standing user rule\nKeep my custom instructions intact\./);

  const codexAfter = await readFile(path.join(home, ".codex", "AGENTS.md"), "utf8");
  assert.doesNotMatch(codexAfter, /host-onboarding\.md/);
  assert.match(codexAfter, /- Keep my Context7 rules\./);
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

  // detectShellRcFootguns warns read-only on --system-prompt-file without --append-system-prompt-file, ignores --append-system-prompt-file and gh aliases
  assert.equal(detectShellRcFootguns("alias claude='claude --system-prompt-file ~/.claude/rules.txt'\nalias gh='/opt/homebrew/bin/gh'\n").length, 1);
  assert.equal(detectShellRcFootguns("alias claude='command claude --append-system-prompt-file ~/.claude/rules.txt'\n").length, 0);
});

test("R4: backupLegacyV2StateRoot moves v2 workstream state aside to field-report-v2-backup-<YYYYMMDD>", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-v2-cut-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateRoot = path.join(dir, "field-report");
  await mkdir(path.join(stateRoot, "workstreams"), { recursive: true });
  await writeFile(path.join(stateRoot, "config.json"), JSON.stringify({ schemaVersion: 2 }));

  const moved = await backupLegacyV2StateRoot(stateRoot, { now: new Date("2026-11-29T12:00:00Z") });
  assert.equal(moved.moved, true);
  assert.equal(moved.to, path.join(dir, "field-report-v2-backup-20261129"));
  await assert.rejects(access(stateRoot));
  assert.equal(JSON.parse(await readFile(path.join(moved.to, "config.json"), "utf8")).schemaVersion, 2);
});
