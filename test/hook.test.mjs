import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");

test("the SessionStart hook prints one line in a registered repo, in each host's shape, and nothing elsewhere", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-hook-"));
  const repo = path.join(root, "repo"), worktree = path.join(root, "wt"), elsewhere = path.join(root, "elsewhere"), state = path.join(root, "state");
  await exec("git", ["init", "-q", "-b", "main", repo]);
  await exec("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  await exec("git", ["worktree", "add", "-q", "-b", "side", worktree], { cwd: repo });
  await exec("git", ["init", "-q", elsewhere]);
  const env = { ...process.env, FIELD_REPORT_STATE_ROOT: state };
  const hook = (cwd, payload) => spawnSync(process.execPath, [cli, "hook", "session-start"], { cwd, env, input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8" });

  assert.deepEqual([hook(repo, {}).status, hook(repo, {}).stdout], [0, "{}\n"], "no state yet: an empty object, exit 0");
  await exec(process.execPath, [cli, "project", "add", "sample", "--repo", repo, "--base", "develop"], { env });
  const line = "Field Report is active for sample (base develop); use the field-report skill.";

  assert.deepEqual(JSON.parse(hook(elsewhere, { cwd: worktree, hook_event_name: "SessionStart" }).stdout), { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: line } });
  assert.deepEqual(JSON.parse(hook(elsewhere, { hook_event_name: "sessionStart", workspace_roots: [repo] }).stdout), { additional_context: line });
  assert.deepEqual(JSON.parse(hook(elsewhere, { hookEventName: "SessionStart", workspacePaths: [worktree] }).stdout), { injectSteps: [{ systemMessage: { systemMessage: line } }] });
  assert.deepEqual(JSON.parse(hook(repo, "").stdout).hookSpecificOutput.additionalContext, line, "with no payload the cwd decides");
  assert.equal(hook(repo, { cwd: elsewhere }).stdout, "{}\n", "a payload directory outside the project wins over a registered process cwd");
  for (const result of [hook(elsewhere, { cwd: elsewhere }), hook(os.tmpdir(), "not json"), hook(elsewhere, "[1,2]")]) {
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "{}\n", ""]);
  }
  await writeFile(path.join(state, "projects", "broken.json"), "{");
  assert.deepEqual([hook(repo, {}).status, hook(repo, {}).stdout], [0, "{}\n"], "a broken state file still exits 0");
});

test("the SessionStart hook answers as soon as the payload is complete, even with stdin left open", async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), "fr-hook-open-"));
  const child = spawn(process.execPath, [cli, "hook", "session-start"], { cwd: os.tmpdir(), env: { ...process.env, FIELD_REPORT_STATE_ROOT: state }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.write("{\"cwd\":\"/\"}");
  const started = Date.now();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("hook did not exit with stdin open")); }, 8000);
    child.on("exit", (status) => { clearTimeout(timer); resolve(status); });
  });
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 1500, "no wait for EOF or the 2s fallback");
});
