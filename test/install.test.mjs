import "./support/seats.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { HOSTS, SKILL_NAMES } from "../src/hosts.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");
const missing = (file) => access(file).then(() => false, () => true);
const json = async (file) => JSON.parse(await readFile(file, "utf8"));

// A temp HOME with no host folders; PATH holds only the fake host CLIs named.
async function sandbox(hostBinaries = []) {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-install-"));
  const bin = path.join(home, "host-bin");
  await mkdir(bin);
  for (const name of hostBinaries) { await writeFile(path.join(bin, name), "#!/bin/sh\n"); await chmod(path.join(bin, name), 0o755); }
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, FIELD_REPORT_CONFIG: path.join(home, ".config", "field-report", "config.json"), FIELD_REPORT_STATE_ROOT: path.join(home, "state") };
  const script = async (name, args = []) => (await exec(process.execPath, [path.resolve("scripts", name), ...args], { env })).stdout;
  return { home, env, script };
}

test("install writes fr, links skills, adds one SessionStart entry per present host, and seeds the config", async () => {
  const { home, env, script } = await sandbox(["claude", "devin"]);
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other-tool start" }] }] } }));
  const output = await script("install.mjs");
  const fr = path.join(home, ".local", "bin", "fr");
  assert.match(await readFile(fr, "utf8"), new RegExp(`exec ".*node.*" "${runtimeRoot}/bin/fr\\.mjs" "\\$@"`));
  assert.match(await readFile(path.join(home, ".local", "bin", "fr-cursor-review"), "utf8"), /fr-cursor-review\.mjs/);
  for (const dir of [".codex/skills", ".claude/skills", ".cursor/skills", ".config/devin/skills"]) {
    for (const name of SKILL_NAMES) assert.equal(await readlink(path.join(home, dir, name)), path.join(runtimeRoot, "skills", name));
  }
  assert.ok(await missing(path.join(home, ".gemini")), "an absent host gets nothing");
  const claude = await json(path.join(home, ".claude", "settings.json"));
  assert.equal(claude.model, "opus");
  assert.deepEqual(claude.hooks.SessionStart, [{ hooks: [{ type: "command", command: "other-tool start" }] }, { hooks: [{ type: "command", command: `${fr} hook session-start` }] }]);
  assert.deepEqual((await json(path.join(home, ".config", "devin", "config.json"))).hooks.SessionStart, [{ hooks: [{ type: "command", command: `${fr} hook session-start` }] }]);
  assert.ok(await missing(path.join(home, ".codex", "hooks.json")), "codex is not present, so it gets skills but no hook");
  assert.deepEqual(await json(env.FIELD_REPORT_CONFIG), await json(path.join(runtimeRoot, "config", "config.example.json")));
  assert.match(output, /\.local\/bin is not on PATH\. Add this line to your shell profile:\n  export PATH=".*\/\.local\/bin:\$PATH"/);
  assert.ok(await missing(env.FIELD_REPORT_STATE_ROOT), "install does not create state");

  await writeFile(env.FIELD_REPORT_CONFIG, "{\"mine\":true}\n");
  await script("install.mjs");
  assert.equal((await json(path.join(home, ".claude", "settings.json"))).hooks.SessionStart.length, 2, "reinstalling keeps one entry");
  assert.deepEqual(await json(env.FIELD_REPORT_CONFIG), { mine: true }, "an existing config is kept");
});

test("install writes each host's entry shape", async () => {
  const { home, script } = await sandbox(["codex", "cursor-agent", "agy"]);
  await script("install.mjs");
  const command = `${path.join(home, ".local", "bin", "fr")} hook session-start`;
  assert.deepEqual((await json(path.join(home, ".codex", "hooks.json"))).hooks.SessionStart, [{ matcher: "startup|clear|compact", hooks: [{ type: "command", command }] }]);
  assert.deepEqual(await json(path.join(home, ".cursor", "hooks.json")), { version: 1, hooks: { sessionStart: [{ command }] } });
  const plugin = path.join(home, ".gemini", "config", "plugins", "field-report");
  assert.deepEqual(await json(path.join(plugin, "hooks.json")), { "field-report": { SessionStart: [{ type: "command", command }] } });
  assert.equal((await json(path.join(plugin, "plugin.json"))).name, "field-report");
  assert.equal(await readlink(path.join(plugin, "skills", "field-report")), path.join(runtimeRoot, "skills", "field-report"));
});

test("install refuses to replace a real skill directory and changes nothing", async () => {
  const { home, script } = await sandbox(["claude"]);
  await mkdir(path.join(home, ".cursor", "skills", "brr"), { recursive: true });
  await assert.rejects(script("install.mjs"), /Refusing to replace .*\.cursor\/skills\/brr: it is a real directory/);
  assert.ok(await missing(path.join(home, ".local", "bin", "fr")));
  assert.ok(await missing(path.join(home, ".claude", "settings.json")));
});

test("uninstall removes exactly what install added; --purge also removes state and config", async () => {
  const { home, env, script } = await sandbox(["claude", "agy"]);
  await mkdir(path.join(home, ".claude", "skills", "someone-else"), { recursive: true });
  await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
  await symlink("/somewhere/else/skill", path.join(home, ".codex", "skills", "foreign"));
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other-tool start" }] }] } }));
  await script("install.mjs");
  await mkdir(env.FIELD_REPORT_STATE_ROOT);
  await script("uninstall.mjs");
  assert.deepEqual((await json(path.join(home, ".claude", "settings.json"))).hooks.SessionStart, [{ hooks: [{ type: "command", command: "other-tool start" }] }]);
  assert.deepEqual(await readdir(path.join(home, ".claude", "skills")), ["someone-else"]);
  assert.deepEqual(await readdir(path.join(home, ".codex", "skills")), ["foreign"]);
  assert.deepEqual(await readdir(path.join(home, ".local", "bin")), []);
  assert.ok(await missing(path.join(home, ".gemini", "config", "plugins", "field-report")), "the agy plugin folder was ours alone");
  assert.ok(!(await missing(env.FIELD_REPORT_CONFIG)) && !(await missing(env.FIELD_REPORT_STATE_ROOT)), "state and config stay without --purge");
  await script("uninstall.mjs", ["--purge"]);
  assert.ok(await missing(env.FIELD_REPORT_CONFIG) && await missing(env.FIELD_REPORT_STATE_ROOT));
  assert.ok((await lstat(path.join(home, ".claude", "settings.json"))).isFile());
});

test("every host in the table has a hook file, an event and a skills folder", () => {
  for (const host of HOSTS) for (const key of ["id", "binary", "skills", "hookFile", "shape", "event"]) assert.ok(host[key], `${host.id} ${key}`);
});
