import "./seats-config.mjs";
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

test("install writes fr, links skills, adds each present host's hook entries, and seeds the config", async () => {
  const { home, env, script } = await sandbox(["claude", "devin"]);
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other-tool start" }] }] } }));
  const output = await script("install.mjs");
  const fr = path.join(home, ".local", "bin", "fr");
  assert.match(await readFile(fr, "utf8"), new RegExp(`exec ".*node.*" "${runtimeRoot}/bin/fr\\.mjs" "\\$@"`));
  assert.match(await readFile(path.join(home, ".local", "bin", "fr-cursor-review"), "utf8"), /fr-cursor-review\.mjs/);
  for (const dir of [".claude/skills", ".config/devin/skills"]) {
    for (const name of SKILL_NAMES) assert.equal(await readlink(path.join(home, dir, name)), path.join(runtimeRoot, "skills", name));
  }
  for (const dir of [".gemini", ".codex", ".cursor"]) assert.ok(await missing(path.join(home, dir)), `absent host ${dir} gets nothing`);
  const claude = await json(path.join(home, ".claude", "settings.json"));
  assert.equal(claude.model, "opus");
  assert.deepEqual(claude.hooks.SessionStart, [{ hooks: [{ type: "command", command: "other-tool start" }] }, { hooks: [{ type: "command", command: `${fr} hook session-start` }] }]);
  assert.deepEqual(claude.hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: `${fr} hook prompt-submit claude` }] }]);
  const devin = (await json(path.join(home, ".config", "devin", "config.json"))).hooks;
  assert.deepEqual(devin, { SessionStart: [{ hooks: [{ type: "command", command: `${fr} hook session-start` }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: `${fr} hook prompt-submit devin` }] }] });
  assert.deepEqual(await json(env.FIELD_REPORT_CONFIG), await json(path.join(runtimeRoot, "config", "config.example.json")));
  assert.match(output, /\.local\/bin is not on PATH\. Add this line to your shell profile:\n  export PATH=".*\/\.local\/bin:\$PATH"/);
  assert.ok(!(await missing(path.join(env.FIELD_REPORT_STATE_ROOT, "branches"))), "install creates the state folder");
  assert.match(output, new RegExp(`Next: ${home}/\\.local/bin/fr doctor`));

  await writeFile(env.FIELD_REPORT_CONFIG, "{\"mine\":true}\n");
  await script("install.mjs");
  assert.equal((await json(path.join(home, ".claude", "settings.json"))).hooks.SessionStart.length, 2, "reinstalling keeps one entry");
  assert.deepEqual(await json(env.FIELD_REPORT_CONFIG), { mine: true }, "an existing config is kept");
});

test("install writes each host's entry shape", async () => {
  const { home, script } = await sandbox(["codex", "cursor-agent", "agy"]);
  await script("install.mjs");
  const fr = path.join(home, ".local", "bin", "fr");
  const command = `${fr} hook session-start`;
  assert.deepEqual((await json(path.join(home, ".codex", "hooks.json"))).hooks, { SessionStart: [{ matcher: "startup|clear|compact", hooks: [{ type: "command", command }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: `${fr} hook prompt-submit codex` }] }] });
  assert.deepEqual(await json(path.join(home, ".cursor", "hooks.json")), { version: 1, hooks: { sessionStart: [{ command }], beforeSubmitPrompt: [{ command: `${fr} hook prompt-submit cursor` }] } });
  const plugin = path.join(home, ".gemini", "config", "plugins", "field-report");
  assert.deepEqual(await json(path.join(plugin, "hooks.json")), { "field-report": { SessionStart: [{ type: "command", command }] } });
  assert.equal((await json(path.join(plugin, "plugin.json"))).name, "field-report");
  assert.equal(await readlink(path.join(plugin, "skills", "field-report")), path.join(runtimeRoot, "skills", "field-report"));
});

test("install refuses to replace what is not ours, and changes nothing", async () => {
  const realDir = await sandbox(["claude", "cursor-agent"]);
  await mkdir(path.join(realDir.home, ".cursor", "skills", "fr-grill-me"), { recursive: true });
  await assert.rejects(realDir.script("install.mjs"), /Refusing to replace .*\.cursor\/skills\/fr-grill-me: it is a real directory/);
  assert.ok(await missing(path.join(realDir.home, ".local", "bin", "fr")));
  assert.ok(await missing(path.join(realDir.home, ".claude", "settings.json")));

  const foreignLink = await sandbox(["claude"]);
  await mkdir(path.join(foreignLink.home, ".claude", "skills"), { recursive: true });
  await symlink("/opt/other/skills/fr-grill-me", path.join(foreignLink.home, ".claude", "skills", "fr-grill-me"));
  await assert.rejects(foreignLink.script("install.mjs"), /Refusing to replace .*fr-grill-me: it links to \/opt\/other\/skills\/fr-grill-me, not a Field Report checkout/);

  const foreignBin = await sandbox(["claude"]);
  await mkdir(path.join(foreignBin.home, ".local", "bin"), { recursive: true });
  await writeFile(path.join(foreignBin.home, ".local", "bin", "fr"), "#!/bin/sh\nexec /usr/bin/some-other-fr \"$@\"\n");
  await assert.rejects(foreignBin.script("install.mjs"), /Refusing to replace .*\/\.local\/bin\/fr: it is not a Field Report launcher/);
  assert.ok(await missing(path.join(foreignBin.home, ".claude")));

  // Another checkout's launcher and skill links are ours to refresh.
  const other = await sandbox(["claude"]);
  await mkdir(path.join(other.home, ".local", "bin"), { recursive: true });
  await writeFile(path.join(other.home, ".local", "bin", "fr"), `#!/bin/sh\nexec "/usr/bin/node" "/elsewhere/field-report/bin/fr.mjs" "$@"\n`);
  await mkdir(path.join(other.home, ".claude", "skills"), { recursive: true });
  await symlink(path.join(runtimeRoot, "skills", "fr-grill-me"), path.join(other.home, ".claude", "skills", "fr-grill-me"));
  // The old brr skill's link is ours, so it goes; someone else's brr stays.
  await symlink(path.join(runtimeRoot, "skills", "brr"), path.join(other.home, ".claude", "skills", "brr"));
  await other.script("install.mjs");
  assert.ok(await lstat(path.join(other.home, ".claude", "skills", "brr")).then(() => false, () => true), "the retired brr link is removed");
  const keeps = await sandbox(["claude"]);
  await mkdir(path.join(keeps.home, ".claude", "skills"), { recursive: true });
  await symlink("/opt/other/skills/brr", path.join(keeps.home, ".claude", "skills", "brr"));
  await keeps.script("install.mjs");
  assert.equal(await readlink(path.join(keeps.home, ".claude", "skills", "brr")), "/opt/other/skills/brr");
  assert.match(await readFile(path.join(other.home, ".local", "bin", "fr"), "utf8"), new RegExp(`${runtimeRoot}/bin/fr\\.mjs`));
});

test("uninstall removes exactly what install added, and the files and folders that leaves empty", async () => {
  const { home, env, script } = await sandbox(["claude", "codex", "cursor-agent", "agy"]);
  await mkdir(path.join(home, ".claude", "skills", "someone-else"), { recursive: true });
  const others = [{ type: "command", command: "/opt/tools/git-fr hook session-start" }, { type: "command", command: "fr hook other-event" }];
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: others }] } }));
  await script("install.mjs");
  // Someone adds a sibling to our group; it is theirs, not ours.
  const settings = await json(path.join(home, ".claude", "settings.json"));
  settings.hooks.SessionStart[1].hooks.push({ type: "command", command: "echo mine" });
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify(settings));
  const output = await script("uninstall.mjs");
  assert.match(output, /removed 2 hook entries from .*\.claude\/settings\.json/);
  assert.deepEqual((await json(path.join(home, ".claude", "settings.json"))).hooks, { SessionStart: [{ hooks: others }, { hooks: [{ type: "command", command: "echo mine" }] }] });
  assert.deepEqual(await readdir(path.join(home, ".claude", "skills")), ["someone-else"]);
  for (const dir of [".codex", ".cursor", ".gemini/config", ".local/bin/fr", ".local/bin/fr-cursor-review"]) assert.ok(await missing(path.join(home, dir)), `${dir} is gone`);
  assert.ok(!(await missing(env.FIELD_REPORT_CONFIG)) && !(await missing(env.FIELD_REPORT_STATE_ROOT)), "state and config stay without --purge");
  await script("uninstall.mjs", ["--purge"]);
  assert.ok(await missing(env.FIELD_REPORT_CONFIG) && await missing(env.FIELD_REPORT_STATE_ROOT));
});

test("hook commands match exactly: a program named fr running hook session-start or prompt-submit <host>", async () => {
  const { isOurCommand } = await import("../src/hosts.mjs");
  for (const command of ["/home/a/.local/bin/fr hook session-start", "\"/home/a b/.local/bin/fr\" hook session-start", "fr hook session-start", "fr hook prompt-submit claude"]) assert.ok(isOurCommand(command), command);
  for (const command of ["/opt/tools/git-fr hook session-start", "fr hook other", "echo fr hook session-start", "/x/fr hook session-start; rm -rf /", "fr hook prompt-submit"]) assert.ok(!isOurCommand(command), command);
});

test("every host in the table has a hook file, a SessionStart event and a skills folder", () => {
  for (const host of HOSTS) for (const key of ["id", "binary", "skills", "hookFile", "shape"]) assert.ok(host[key], `${host.id} ${key}`);
  for (const host of HOSTS) assert.ok(host.events["session-start"], `${host.id} session-start`);
});
