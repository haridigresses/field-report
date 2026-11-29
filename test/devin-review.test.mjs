import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArgs, projectConfigs, reviewConfig, runReview } from "../bin/fr-devin-review.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const tree = "c".repeat(40);

test("P6: reviewConfig preserves only account/shell keys, disables write tools, requires ExecExact diff + ask Exec(*), and omits permission_mode", () => {
  const cfg = reviewConfig({ version: 2, permission_mode: "dangerous", devin: { token: "t" }, shell: { zsh: true }, mcpServers: { bad: {} }, permissions: { allow: ["*"] } }, base, head);
  assert.equal("permission_mode" in cfg, false, "P6: user permission_mode must never pass through");
  assert.deepEqual(cfg.devin, { token: "t" });
  assert.deepEqual(cfg.mcpServers, {});
  assert.deepEqual(cfg.hooks, {});
  assert.deepEqual(cfg.disabled_tools, ["write", "edit", "apply_patch", "notebook_edit", "write_plan", "write_to_process", "request_scope"]);
  assert.deepEqual(cfg.permissions.allow, ["read", "grep", "glob", `ExecExact(git diff --no-ext-diff --no-textconv ${base} ${head} --)`]);
  assert.deepEqual(cfg.permissions.ask, ["Exec(*)"]);
  assert.deepEqual(cfg.permissions.deny, [
    "write",
    "edit",
    "apply_patch",
    "notebook_edit",
    "write_plan",
    "write_to_process",
    "Write(*)",
    "WriteToProcess(*)",
    "mcp__*"
  ]);
  assert.equal(Object.values(cfg.read_config_from).every((v) => v === false), true);
  assert.doesNotThrow(() => reviewConfig(null, base, head));
  assert.doesNotThrow(() => reviewConfig("string", base, head));
  assert.throws(() => reviewConfig({}, base, head, { treeSha: "not-a-sha" }), /--tree must be a 40-character SHA/);
  assert.deepEqual(
    reviewConfig({}, base, head, { treeSha: tree }).permissions.allow,
    ["read", "grep", "glob", `ExecExact(git diff --no-ext-diff --no-textconv ${base} ${tree} --)`]
  );
});

test("projectConfigs detects .devin and .mcp.json in repo parents but stops at home directory", async (t) => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "fr-devin-home-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));
  await writeFile(path.join(fakeHome, ".mcp.json"), "{}");
  const repo = path.join(fakeHome, "repos", "app");
  const sub = path.join(repo, "packages", "sub");
  await mkdir(sub, { recursive: true });
  assert.deepEqual(projectConfigs(sub, fakeHome), [], "personal ~/.mcp.json at HOME must be ignored");

  await mkdir(path.join(repo, ".devin"), { recursive: true });
  await writeFile(path.join(repo, ".devin", "config.local.json"), "{}");
  const found = projectConfigs(sub, fakeHome);
  assert.equal(found.length, 1);
  assert.match(found[0], /\.devin\/config\.local\.json$/);
});

test("C7: runReview writes temporary config, warns instead of refusing on workspace .mcp.json/.devin, omits --sandbox, and cleans up after exit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-devin-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompt = path.join(root, "prompt.txt");
  await writeFile(prompt, "review prompt");
  await writeFile(path.join(root, ".mcp.json"), "{}");
  let tempConfigPath = null;
  const warnings = [];
  const spawnFn = (cmd, args) => {
    assert.equal(cmd, "devin");
    assert.equal(args.includes("--sandbox"), false);
    assert.equal(args.includes("--permission-mode"), false, "P6: --permission-mode auto must not be passed");
    tempConfigPath = args[args.indexOf("--config") + 1];
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(async () => {
      const written = JSON.parse(await readFile(tempConfigPath, "utf8"));
      assert.deepEqual(written.mcpServers, {});
      assert.deepEqual(written.hooks, {});
      child.emit("exit", 0, null);
    });
    return child;
  };
  const code = await runReview(["--base", base, "--head", head, "--model", "swe-1.6", "--prompt-file", prompt], {
    cwd: root,
    home: os.homedir(),
    env: { ...process.env, XDG_CONFIG_HOME: root },
    onWarn: (msg) => warnings.push(msg),
    spawnFn
  });
  assert.equal(code, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /WARN fr-devin-review: workspace has project Devin\/MCP config \(\.mcp\.json\)/);
  assert.equal(existsSync(tempConfigPath), false);
});

test("parseArgs validates required flags", () => {
  assert.throws(() => parseArgs(["--base", base]), /missing --head/);
});
