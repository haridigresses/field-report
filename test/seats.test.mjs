import "./seats-config.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { EXAMPLE_SEATS } from "./seats-config.mjs";
import { launchCommand, loadConfig, parseConfig, useConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const example = JSON.parse(await readFile(EXAMPLE_SEATS, "utf8"));
const clone = () => structuredClone(example);

test("the example config runs a three-seat panel, ships read-only review commands and sandboxed first-use commands", () => {
  const config = parseConfig(example);
  assert.deepEqual(config.panel, ["correctness", "design", "first-use"]);
  assert.deepEqual(Object.keys(config.seats), ["correctness", "design", "intent", "first-use"]);
  assert.ok(config.purpose.length);
  for (const model of Object.values(config.models)) assert.match(model.launch, /^cd \{(repo|sandbox)\} && FIELD_REPORT_REVIEW=1 /, `${model.id} marks its run as a review`);
  const sandboxed = Object.values(config.models).filter((model) => model.launch.includes("{sandbox}"));
  assert.deepEqual(sandboxed.map((model) => model.id).sort(), [...config.seats["first-use"]].sort(), "only first-use models write, and only in the sandbox");
  const firstUse = sandboxed.map((model) => model.launch).join("\n");
  assert.match(firstUse, /codex exec .*-s workspace-write .*exclude_slash_tmp=true .*exclude_tmpdir_env_var=true .*-C \{sandbox\}/);
  assert.match(firstUse, /claude --print --permission-mode acceptEdits .*--setting-sources "" .*"allowUnsandboxedCommands":false/);
  const commands = Object.values(config.models).filter((model) => !model.launch.includes("{sandbox}")).map((model) => model.launch).join("\n");
  for (const cli of [/codex exec .*-s read-only --ignore-user-config/, /fr-cursor-review --model cursor-grok-4\.6-high --print --output-format text --sandbox disabled/, /claude --print .*--strict-mcp-config --mcp-config '\{"mcpServers":\{\}\}'/, /agy --disable-slash-commands .*"allow": \["command\(\{diff\}\)", .*"deny": \["write_file\(\*\)", "edit_file\(\*\)", "mcp\(\*\)"\]/]) assert.match(commands, cli);
  // Plain-text output: recording finds the JSON object, so no CLI needs its own unwrapper.
  assert.match(config.models["gemini-4-neon"].launch, /--add-dir "\$\(dirname \{prompt\}\)" .*-p "Read the review brief at \{prompt\} in full/, "agy reads the brief by path, not as an argument");
  assert.doesNotMatch(commands, /command\(git |command\(rg|\$\(cat|claude-aws|--json|--output-format (json|stream-json)|devin/);
});

test("the config rejects malformed models, seats, panel and purpose", () => {
  const broken = (edit) => { const raw = clone(); edit(raw); return () => parseConfig(raw); };
  assert.throws(broken((raw) => { raw.schemaVersion = 1; }), /schemaVersion must be 2/);
  assert.throws(broken((raw) => { raw.schemaVersion = 3; }), /schemaVersion must be 2/);
  assert.throws(broken((raw) => { raw.models = {}; }), /models is empty/);
  assert.throws(broken((raw) => { raw.models["bad id"] = { launch: "x" }; }), /must be one token/);
  assert.throws(broken((raw) => { raw.models["grok-4.6"].launch = " "; }), /launch must be the command/);
  assert.throws(broken((raw) => { raw.models["grok-4.6"].launch = "x {promt}"; }), /uses \{promt\}; placeholders are \{prompt\}/);
  assert.throws(broken((raw) => { raw.models["grok-4.6"].kind = "cursor"; }), /unknown key "kind"/);
  assert.throws(broken((raw) => { raw.seats.intent = []; }), /seats\.intent must list at least one model id/);
  assert.doesNotThrow(broken((raw) => { delete raw.seats.intent; }), "a seat outside the panel may list no models");
  assert.throws(broken((raw) => { delete raw.seats.design; }), /panel runs design, but seats\.design lists no models/);
  assert.throws(broken((raw) => { raw.panel = ["review"]; }), /panel has unknown seat review/);
  assert.throws(broken((raw) => { raw.panel = []; }), /panel must list the seats/);
  assert.throws(broken((raw) => { delete raw.purpose; }), /purpose must list at least one model id, because seats\.design reads/);
  assert.doesNotThrow(broken((raw) => { delete raw.purpose; delete raw.seats.design; raw.panel = ["correctness"]; }), "no design seat, no purpose step");
  assert.throws(broken((raw) => { raw.seats.design = ["not-a-model"]; }), /seats\.design lists "not-a-model", which is not in models/);
  assert.throws(broken((raw) => { raw.seats.design = ["grok-4.6", "grok-4.6"]; }), /lists a model twice/);
  assert.throws(broken((raw) => { raw.seats["cheap-review"] = ["grok-4.6"]; }), /unknown seat cheap-review/);
  assert.throws(broken((raw) => { raw.plans = {}; }), /unknown key "plans"/);
});

test("a launch command fills placeholders, quoting paths and leaving JSON braces alone", async () => {
  try {
    useConfig({ schemaVersion: 2, models: { m: { launch: `cd {repo} && tool --model {model} --allow "Bash({diff})" --cfg '{"mcpServers":{}}' < {prompt} > {output}` }, s: { launch: "cd {sandbox} && tool" } }, seats: { correctness: ["m"] }, panel: ["correctness"], purpose: ["m"] });
    const command = launchCommand("m", { repo: "/tmp/it's here", prompt: "/s/p.md", output: "/s/p.out", diff: "git diff a b --" });
    assert.equal(command, `cd '/tmp/it'"'"'s here' && tool --model m --allow "Bash(git diff a b --)" --cfg '{"mcpServers":{}}' < '/s/p.md' > '/s/p.out'`);
    assert.equal(launchCommand("unknown", {}), null);
    assert.throws(() => launchCommand("s", { repo: "/r" }), /s launches in a \{sandbox\}, which only a first-use brief has/);
    assert.equal(launchCommand("s", { sandbox: "/state/sandboxes/b1" }), "cd '/state/sandboxes/b1' && tool");
    // The quoted path survives a real shell.
    assert.equal((await exec("sh", ["-c", `cd '/' && echo {repo}`.replace("{repo}", "'/tmp/it'\"'\"'s here'")])).stdout.trim(), "/tmp/it's here");
  } finally { useConfig(null); }
});

test("a missing config file explains how to create one", () => {
  const previous = process.env.FIELD_REPORT_CONFIG;
  try {
    process.env.FIELD_REPORT_CONFIG = path.join(os.tmpdir(), "fr-no-such-config.json");
    useConfig(null);
    assert.throws(() => loadConfig(), /No Field Report config at .*fr-no-such-config\.json\. Copy .*config\.example\.json/);
  } finally { process.env.FIELD_REPORT_CONFIG = previous; useConfig(null); }
});

test("fr seats prints the panel, the seats and the purpose models", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-seats-cli-"));
  const file = path.join(dir, "config.json");
  await writeFile(file, JSON.stringify(clone()));
  const { stdout } = await exec(process.execPath, [path.resolve("bin/fr.mjs"), "seats"], { env: { ...process.env, FIELD_REPORT_CONFIG: file } });
  assert.match(stdout, new RegExp(`Config: ${file}`));
  assert.match(stdout, /^intent: gemini-4-neon \(default\), claude-opus-5-5, claude-fable-5-1, claude-fable-5$/m);
  assert.match(stdout, /^panel \(runs by default\): correctness, design, first-use$/m);
  assert.match(stdout, /^purpose: gpt-5\.6-sol \(default\), claude-fable-5, gemini-4-neon$/m);
  assert.doesNotMatch(stdout, /also configured/, "every example model has a place");
});
