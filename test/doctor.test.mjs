import "./seats-config.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { defaultProbe, doctor, formatDoctor, launchBinary } from "../src/doctor.mjs";
import { install } from "../src/install.mjs";
import { parseConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");

const rawConfig = {
  schemaVersion: 2,
  models: { "cursor-x": { launch: "cd {repo} && fr-cursor-review --model x < {prompt}" }, "gpt-x": { launch: "cd {repo} && codex exec -m {model} < {prompt}" }, "claude-x": { launch: "cd {repo} && command claude --print < {prompt}" }, "spare-x": { launch: "devin -p" } },
  seats: { correctness: ["gpt-x"], design: ["gpt-x"], intent: ["claude-x"] }
};
const config = parseConfig(rawConfig);

// A temp HOME after install, with fake host CLIs on PATH.
async function installedHome(binaries = ["codex", "claude", "devin", "cursor-agent"]) {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-"));
  const bin = path.join(home, "host-bin");
  await mkdir(bin);
  for (const name of binaries) { await writeFile(path.join(bin, name), "#!/bin/sh\n"); await chmod(path.join(bin, name), 0o755); }
  const env = { PATH: [path.join(home, ".local", "bin"), bin].join(path.delimiter) };
  const stateRoot = path.join(home, "state");
  await install({ runtimeRoot, home, env, configFile: path.join(home, "config.json"), stateRoot });
  return { home, env, stateRoot };
}

// Real filesystem; a signed-in gh.
const probe = { ...defaultProbe(), run: async (command, args, options) => (command === "gh" ? { code: 0, stdout: "" } : defaultProbe().run(command, args, options)) };
const byLabel = (results, label) => results.find((item) => item.label === label);

test("launchBinary reads the program a template runs", () => {
  assert.equal(launchBinary("cd {repo} && codex exec -m x"), "codex");
  assert.equal(launchBinary("cd {repo} && command claude --print"), "claude");
  assert.equal(launchBinary("fr-cursor-review --model x < {prompt}"), "fr-cursor-review");
});

test("doctor passes on a fully installed machine", async () => {
  const { home, env, stateRoot } = await installedHome();
  const results = await doctor({ runtimeRoot, stateRoot, home, env, nodeVersion: "24.1.0", loadConfig: () => config, probe });
  assert.deepEqual(results.filter((item) => item.level !== "ok"), []);
  for (const label of ["claude hook", "codex hook", "devin hook", "claude skills", "devin skills"]) assert.equal(byLabel(results, label).level, "ok", label);
  assert.equal(byLabel(results, "agy hook"), undefined, "an absent host needs no hook");
  assert.equal(byLabel(results, "agy skills"), undefined, "or skills");
  assert.match(formatDoctor(results), /Ready\.$/);
});

test("doctor fails a missing hook or skill link and a seat with no runnable model, and warns on a missing CLI", async () => {
  const { home, env, stateRoot } = await installedHome(["codex", "claude"]);
  await writeFile(path.join(home, ".claude", "settings.json"), "{}");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(home, ".codex", "skills", "fr-grill-me"));
  const results = await doctor({ runtimeRoot, stateRoot, home, env, nodeVersion: "24.1.0", loadConfig: () => config, probe });
  assert.equal(byLabel(results, "claude hook").level, "fail");
  assert.match(byLabel(results, "codex skills").detail, /^fr-grill-me not linked/);
  assert.equal(byLabel(results, "launch gpt-x").level, "ok");
  assert.equal(byLabel(results, "launch spare-x").level, "warn");
  assert.match(byLabel(results, "launch cursor-x").detail, /^cursor-agent not on PATH/, "fr-cursor-review needs cursor-agent too");
  assert.equal(byLabel(results, "seat intent"), undefined);
  await rm(path.join(home, "host-bin", "claude"));
  const later = await doctor({ runtimeRoot, stateRoot, home, env, nodeVersion: "24.1.0", loadConfig: () => config, probe });
  assert.equal(byLabel(later, "launch claude-x").level, "warn");
  assert.match(byLabel(later, "launch claude-x").detail, /trim the config to the CLIs you have \(fr ui, or the config file\)/);
  assert.equal(byLabel(later, "seat intent").level, "fail", "intent lists only claude-x");
  assert.equal(byLabel(later, "seat correctness"), undefined);
});

test("doctor warns when a launch command runs its reviewer without saving a transcript", async () => {
  const { home, env, stateRoot } = await installedHome();
  const unsaved = parseConfig({ ...structuredClone(rawConfig), models: { ...rawConfig.models, "claude-x": { launch: "cd {repo} && claude --print --no-session-persistence < {prompt}" } } });
  const results = await doctor({ runtimeRoot, stateRoot, home, env, nodeVersion: "24.1.0", loadConfig: () => unsaved, probe });
  assert.equal(byLabel(results, "transcript claude-x").level, "warn");
  assert.match(byLabel(results, "transcript claude-x").detail, /leave no transcript/);
  assert.equal(byLabel(results, "transcript gpt-x"), undefined);
});

test("the example config saves every reviewer's transcript", async () => {
  const { readFile } = await import("node:fs/promises");
  assert.doesNotMatch(await readFile(path.join(runtimeRoot, "config", "config.example.json"), "utf8"), /--no-session-persistence/);
});

test("doctor reports an uninstalled machine and a config it cannot read", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-bare-"));
  const old = () => parseConfig({ schemaVersion: 1, seats: {} });
  const results = await doctor({ runtimeRoot, stateRoot: path.join(home, "state"), home, env: { PATH: "/usr/bin" }, nodeVersion: "18.19.0", loadConfig: old, probe: { ...probe, run: async () => ({ code: "ENOENT", stdout: "" }) } });
  for (const label of ["node", "git", "fr", "state", "config"]) assert.equal(byLabel(results, label).level, "fail", label);
  assert.match(byLabel(results, "config").detail, /schemaVersion must be 2/);
  assert.equal(byLabel(results, "gh").level, "warn");
});

test("fr doctor only reads: it creates no state on an uninitialized machine", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-cli-"));
  const stateRoot = path.join(home, "state");
  await exec(process.execPath, [path.resolve("bin/fr.mjs"), "doctor"], { env: { ...process.env, HOME: home, FIELD_REPORT_STATE_ROOT: stateRoot } }).catch((error) => assert.match(error.stdout, /FAIL state/));
  await assert.rejects(access(stateRoot));
});

