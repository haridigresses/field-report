import "./support/seats.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { agyModelIds, cursorModelIds, defaultProbe, devinModelIds, doctor, formatDoctor } from "../src/doctor.mjs";
import { installHostHooks } from "../src/host-hooks.mjs";
import { ensureZshenvPath, skillHostDirs, SKILL_NAMES } from "../src/install.mjs";
import { parseSeatConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");

const config = parseSeatConfig({
  schemaVersion: 1,
  seats: {
    correctness: { models: [{ id: "gpt-x", launch: "codex" }] },
    design: { models: [{ id: "grok-x", launch: "cursor", cliModel: "cursor-grok-x-high" }, { id: "neon-x", launch: "agy", cliModel: "neon-x-high" }] },
    intent: { models: [{ id: "claude-x", launch: "claude" }, { id: "swe-x", launch: "devin" }] }
  }
});

async function installedHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-"));
  const binDir = path.join(home, ".local", "bin");
  await mkdir(binDir, { recursive: true });
  for (const binName of ["fr", "fr-cursor-review", "fr-devin-review"]) {
    const target = path.join(binDir, binName);
    await writeFile(target, "#!/bin/sh\n", { mode: 0o755 });
    await chmod(target, 0o755);
  }
  for (const host of skillHostDirs(home)) {
    await mkdir(host, { recursive: true });
    for (const name of SKILL_NAMES) await symlink(path.join(runtimeRoot, "skills", name), path.join(host, name));
  }
  await ensureZshenvPath(home, { platform: "linux" });
  const hooks = await installHostHooks({ frBin: path.join(binDir, "fr"), repoRoot: runtimeRoot, home });
  await writeFile(path.join(home, ".codex", "config.toml"), [
    `[hooks.state."${hooks.codexHooksPath}:session_start:0:0"]`,
    `trusted_hash = "sha256:${"a".repeat(64)}"`,
    "",
    `[hooks.state."${hooks.codexHooksPath}:user_prompt_submit:0:0"]`,
    `trusted_hash = "sha256:${"b".repeat(64)}"`
  ].join("\n"));

  const stateRoot = path.join(home, "state");
  await mkdir(stateRoot);
  await writeFile(path.join(stateRoot, "config.json"), JSON.stringify({ schemaVersion: 3 }));
  return { home, stateRoot };
}

function probeWith(commands) {
  const real = defaultProbe();
  return {
    ...real,
    run: async (command, args, options) => {
      if (command === "git") return real.run(command, args, options);
      const key = `${command} ${args.join(" ")}`;
      return commands[key] || { code: "ENOENT", stdout: "", stderr: "" };
    }
  };
}

const allCommands = {
  "codex --version": { code: 0, stdout: "codex 0.153.4\n" },
  "claude --version": { code: 0, stdout: "claude 2.1.330\n" },
  "cursor-agent --version": { code: 0, stdout: "2026.11.19\n" },
  "cursor-agent --list-models": { code: 0, stdout: "Available models\n\ncursor-grok-x-high - Grok X High\n" },
  "agy --version": { code: 0, stdout: "agy 2.35.2\n" },
  "agy models": { code: 0, stdout: "neon-x\tNeon X\n" },
  "devin --version": { code: 0, stdout: "devin 3000.15.14\n" },
  "devin models list --format json": { code: 0, stdout: JSON.stringify({ families: [{ slug: "swe-x", aliases: [], variants: [] }] }) },
  "gh auth status": { code: 0, stdout: "" },
  "zsh --version": { code: 0, stdout: "zsh 5.9\n" }
};

const byLabel = (results, label) => results.find((item) => item.label === label);

test("model list parsers handle Cursor, Antigravity, and Devin outputs", () => {
  assert.deepEqual([...cursorModelIds("Available models\n\nauto - Auto\ngpt-5.3-codex-low - Codex\n")], ["auto", "gpt-5.3-codex-low"]);
  assert.deepEqual([...agyModelIds("Header\ngemini-4-neon\tGemini 4 Neon\n")], ["gemini-4-neon"]);
  assert.deepEqual([...devinModelIds(JSON.stringify({ families: [{ slug: "swe-1.6", aliases: ["swe-latest"], variants: [{ model_uid: "swe-1.6-fast" }] }] }))], ["swe-1.6", "swe-latest", "swe-1.6-fast"]);
});

test("doctor passes with 0 warnings on a cleanly configured 5-host machine", async (t) => {
  const { home, stateRoot } = await installedHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const results = await doctor({
    runtimeRoot,
    stateRoot,
    home,
    platform: "linux",
    env: { PATH: path.join(home, ".local", "bin") },
    nodeVersion: "22.20.0",
    loadConfig: () => config,
    probe: probeWith(allCommands)
  });
  assert.deepEqual(results.filter((item) => item.level !== "ok"), []);
  assert.match(formatDoctor(results), /Ready\.$/);
});

test("R4, L7, P5 & P7: doctor warns read-only (never fails) on untrusted Codex hooks, claude --system-prompt-file aliases, legacy CLAUDE.md/cursor rules, disableAllHooks=true, disabled Agy plugin, and core.hooksPath fr gate checkout/commit hooks", async (t) => {
  const { home, stateRoot } = await installedHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, ".codex", "config.toml"), "");
  await writeFile(path.join(home, ".zshrc"), "alias claude='claude --system-prompt-file ~/.claude/rules.md'\n");
  await writeFile(path.join(home, ".claude", "CLAUDE.md"), "<!-- field-report-host -->\nold\n<!-- /field-report-host -->\n");
  await writeFile(path.join(home, ".claude", "settings.local.json"), JSON.stringify({ disableAllHooks: true }));
  await mkdir(path.join(home, ".cursor", "rules"), { recursive: true });
  await writeFile(path.join(home, ".cursor", "rules", "field-report.mdc"), "legacy cursor rule\n");
  await mkdir(path.join(home, ".gemini", "config"), { recursive: true });
  await writeFile(path.join(home, ".gemini", "config", "config.json"), JSON.stringify({ plugins: { "field-report": { enabled: false } } }));

  // P7: registered project using core.hooksPath (.githooks/pre-commit) invoking legacy fr gate checkout / fr gate commit
  const hookRepo = path.join(home, "hook-repo");
  await exec("git", ["init", "-b", "main", hookRepo]);
  await exec("git", ["-C", hookRepo, "config", "core.hooksPath", ".githooks"]);
  await mkdir(path.join(hookRepo, ".githooks"), { recursive: true });
  await writeFile(path.join(hookRepo, ".githooks", "pre-commit"), "#!/bin/sh\nfr gate checkout && fr gate commit\n", { mode: 0o755 });
  await mkdir(path.join(stateRoot, "projects"), { recursive: true });
  await writeFile(path.join(stateRoot, "projects", "hooked.json"), JSON.stringify({ id: "hooked", label: "Hooked", repoPath: hookRepo }));

  const results = await doctor({
    runtimeRoot,
    stateRoot,
    home,
    platform: "linux",
    env: { PATH: path.join(home, ".local", "bin") },
    nodeVersion: "22.20.0",
    loadConfig: () => config,
    probe: probeWith(allCommands)
  });
  assert.deepEqual(results.filter((item) => item.level === "fail"), [], "L7 & P7: none of these read-only host/hook checks may hard-fail");
  assert.equal(byLabel(results, "codex hook trust").level, "warn");
  assert.equal(byLabel(results, "shell .zshrc:1").level, "warn");
  assert.equal(byLabel(results, "claude CLAUDE.md").level, "warn");
  assert.equal(byLabel(results, "claude local settings").level, "warn");
  assert.equal(byLabel(results, "legacy cursor rule").level, "warn");
  assert.equal(byLabel(results, "antigravity plugin").level, "warn");
  const hookWarn = byLabel(results, "project hooked");
  assert.equal(hookWarn.level, "warn");
  assert.match(hookWarn.detail, /\.githooks\/pre-commit.*fr gate checkout.*fr gate commit/);
});

test("fr doctor never creates state on an uninitialized machine", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateRoot = path.join(home, "state");
  await exec(process.execPath, [path.resolve("bin/fr.mjs"), "doctor"], {
    env: { ...process.env, ZDOTDIR: home, HOME: home, FIELD_REPORT_HOME: home, FIELD_REPORT_STATE_ROOT: stateRoot }
  }).catch((error) => assert.match(error.stdout, /FAIL state/));
  await assert.rejects(access(stateRoot));
});
