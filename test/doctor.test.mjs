import "./support/seats.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { defaultProbe, doctor, formatDoctor, launchBinary } from "../src/doctor.mjs";
import { skillHostDirs, SKILL_NAMES } from "../src/install.mjs";
import { parseConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");

const config = parseConfig({
  schemaVersion: 2,
  models: { "gpt-x": { launch: "cd {repo} && codex exec -m {model} < {prompt}" }, "claude-x": { launch: "cd {repo} && command claude --print < {prompt}" }, "spare-x": { launch: "devin -p" } },
  seats: { correctness: ["gpt-x"], design: ["gpt-x"], intent: ["claude-x"] }
});

// Fake reviewer CLIs on a PATH directory.
async function binaries(home, names) {
  const dir = path.join(home, "fake-bin");
  await mkdir(dir, { recursive: true });
  for (const name of names) { await writeFile(path.join(dir, name), "#!/bin/sh\n"); await chmod(path.join(dir, name), 0o755); }
  return dir;
}

async function installedHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-"));
  await mkdir(path.join(home, ".local", "bin"), { recursive: true });
  await writeFile(path.join(home, ".local", "bin", "fr"), "#!/bin/sh\n");
  await writeFile(path.join(home, ".local", "bin", "fr-cursor-review"), "#!/bin/sh\n");
  for (const host of skillHostDirs(home)) {
    await mkdir(host, { recursive: true });
    for (const name of SKILL_NAMES) await symlink(path.join(runtimeRoot, "skills", name), path.join(host, name));
  }
  const stateRoot = path.join(home, "state");
  await mkdir(stateRoot);
  await writeFile(path.join(stateRoot, "config.json"), "{}");
  return { home, stateRoot };
}

// Real filesystem; fake CLIs.
function probeWith(commands) {
  const real = defaultProbe();
  return { ...real, run: async (command, args, options) => {
    if (command === "git") return real.run(command, args, options);
    const key = `${command} ${args.join(" ")}`;
    return commands[key] || { code: "ENOENT", stdout: "", stderr: "" };
  } };
}

const allCommands = { "gh auth status": { code: 0, stdout: "" } };

const byLabel = (results, label) => results.find((item) => item.label === label);

test("launchBinary reads the program a template runs", () => {
  assert.equal(launchBinary("cd {repo} && codex exec -m x"), "codex");
  assert.equal(launchBinary("cd {repo} && command claude --print"), "claude");
  assert.equal(launchBinary("fr-cursor-review --model x < {prompt}"), "fr-cursor-review");
});

test("doctor passes on a fully installed machine", async () => {
  const { home, stateRoot } = await installedHome();
  const bin = await binaries(home, ["codex", "claude", "devin"]);
  const results = await doctor({ runtimeRoot, stateRoot, home, env: { PATH: [path.join(home, ".local", "bin"), bin].join(path.delimiter) }, nodeVersion: "24.1.0", loadConfig: () => config, probe: probeWith(allCommands) });
  assert.deepEqual(results.filter((item) => item.level !== "ok"), []);
  assert.match(formatDoctor(results), /Ready\.$/);
});

test("doctor fails a seated model whose launch binary is missing and warns on an unseated one", async () => {
  const { home, stateRoot } = await installedHome();
  const bin = await binaries(home, ["codex"]);
  const results = await doctor({ runtimeRoot, stateRoot, home, env: { PATH: [path.join(home, ".local", "bin"), bin].join(path.delimiter) }, nodeVersion: "24.1.0", loadConfig: () => config, probe: probeWith(allCommands) });
  assert.equal(byLabel(results, "launch gpt-x").level, "ok");
  assert.equal(byLabel(results, "launch claude-x").level, "fail");
  assert.equal(byLabel(results, "launch spare-x").level, "warn");
  assert.match(formatDoctor(results), /problem\(s\) to fix/);
});

test("doctor reports an uninstalled machine and a broken config", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-bare-"));
  const results = await doctor({ runtimeRoot, stateRoot: path.join(home, "state"), home, env: { PATH: "/usr/bin" }, nodeVersion: "18.19.0", loadConfig: () => { throw new Error("Config: schemaVersion must be 2"); }, probe: probeWith({}) });
  for (const label of ["node", "fr launcher", "state", "config"]) assert.equal(byLabel(results, label).level, "fail", label);
  assert.equal(byLabel(results, "PATH").level, "warn");
  assert.equal(byLabel(results, "gh").level, "warn");
  assert.ok(results.some((item) => item.label.startsWith("skills ") && item.level === "fail"));
});

test("fr doctor does not create state on an uninitialized machine", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-doctor-cli-"));
  const stateRoot = path.join(home, "state");
  await exec(process.execPath, [path.resolve("bin/fr.mjs"), "doctor"], { env: { ...process.env, HOME: home, FIELD_REPORT_STATE_ROOT: stateRoot } }).catch((error) => assert.match(error.stdout, /FAIL state/));
  await assert.rejects(access(stateRoot));
});

