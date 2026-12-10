import "./seats-config.mjs";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { githubSlug } from "../src/repository.mjs";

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

test("the prompt-submit hook keeps the developer's words in a registered repo, and nothing else", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-capture-"));
  const repo = path.join(root, "repo"), worktree = path.join(root, "wt"), elsewhere = path.join(root, "elsewhere"), state = path.join(root, "state");
  await exec("git", ["init", "-q", "-b", "main", repo]);
  await exec("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  await exec("git", ["worktree", "add", "-q", "-b", "side", worktree], { cwd: repo });
  await exec("git", ["init", "-q", elsewhere]);
  const env = { ...process.env, FIELD_REPORT_STATE_ROOT: state };
  await exec(process.execPath, [cli, "project", "add", "sample", "--repo", repo], { env });
  const hook = (host, payload, extra = {}) => spawnSync(process.execPath, [cli, "hook", "prompt-submit", host], { cwd: elsewhere, env: { ...env, ...extra }, input: JSON.stringify(payload), encoding: "utf8" });
  const transcript = path.join(root, "t.jsonl");
  const line = (value) => `${JSON.stringify(value)}\n`;
  await writeFile(transcript, [
    line({ type: "user", message: { content: "earlier question" } }),
    line({ type: "assistant", message: { content: [{ type: "text", text: `${"x".repeat(2000)}Shall I go ahead?` }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } })
  ].join(""));

  assert.deepEqual([hook("claude", { cwd: worktree, prompt: "yes, do it", transcript_path: transcript }).status, hook("claude", { cwd: worktree, prompt: "yes" }).stdout], [0, "{}\n"]);
  assert.equal(hook("cursor", { workspace_roots: [repo], prompt: "from cursor", transcript_path: transcript }).stdout, "{\"continue\":true}\n", "Cursor gets the reply it expects");
  hook("claude", { cwd: elsewhere, prompt: "not a project" });
  hook("claude", { cwd: repo, prompt: "<task-notification>\n<task-id>b1</task-id>" });
  hook("claude", { cwd: repo, prompt: "brief text" }, { FIELD_REPORT_REVIEW: "1" });
  hook("codex", { cwd: repo, prompt: "a subagent's task", agent_id: "agent-1", agent_type: "worker" });
  hook("claude", { cwd: repo, prompt: "<pasted_content id=\"a\">\nnotes\n</pasted_content id=\"a\">" });
  hook("claude", { cwd: repo, prompt: "<!-- reply 2 --> agreed" });
  hook("claude", { cwd: repo, prompt: "<requirements>keep it small</requirements>" });

  const captured = (await readFile(path.join(state, "captures", "sample.jsonl"), "utf8")).trim().split("\n").map((text) => JSON.parse(text));
  assert.deepEqual(captured.map((entry) => entry.message), ["yes, do it", "yes", "from cursor", "<pasted_content id=\"a\">\nnotes\n</pasted_content id=\"a\">", "<!-- reply 2 --> agreed", "<requirements>keep it small</requirements>"]);
  assert.equal(captured[0].branch, "side");
  assert.equal(captured[0].replyTail.length, 1024, "the last ~1 KB of the agent's text, past its tool call");
  assert.ok(captured[0].replyTail.endsWith("Shall I go ahead?"));
  assert.equal(captured[0].host, "claude");
  assert.equal(captured[0].noTranscript, undefined);
  assert.deepEqual([captured[1].replyTail, captured[1].noTranscript], [undefined, true], "no transcript, no tail, and the capture says so");
  assert.equal(captured[2].host, "cursor");
  assert.equal(captured[2].replyTail, undefined, "a Claude transcript read as Cursor's gives no tail");
  assert.equal(captured[2].noTranscript, undefined);
});

test("hooks run from a reviewer launch stay silent", () => {
  const result = spawnSync(process.execPath, [cli, "hook", "session-start"], { cwd: process.cwd(), env: { ...process.env, FIELD_REPORT_REVIEW: "1" }, input: "{}", encoding: "utf8" });
  assert.deepEqual([result.status, result.stdout], [0, "{}\n"]);
});

test("an unregistered clone of a registered GitHub repository gets a notice, not silence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-hook-clone-"));
  const repo = path.join(root, "repo"), release = path.join(root, "release"), clone = path.join(root, "second clone"), other = path.join(root, "other"), state = path.join(root, "state");
  for (const dir of [repo, release, clone, other]) await exec("git", ["init", "-q", "-b", "main", dir]);
  for (const dir of [repo, release]) await exec("git", ["remote", "add", "origin", "https://github.com/Acme/Widget.git"], { cwd: dir });
  await exec("git", ["remote", "add", "origin", "git@github.com:acme/widget.git"], { cwd: clone });
  await exec("git", ["remote", "add", "origin", "https://github.com/acme/other.git"], { cwd: other });
  const env = { ...process.env, FIELD_REPORT_STATE_ROOT: state };
  for (const [id, dir, base] of [["widget", repo, "main"], ["widget-release", release, "release"]]) await exec(process.execPath, [cli, "project", "add", id, "--repo", dir, "--github", "Acme/Widget", "--base", base], { env });
  const hook = (cwd) => JSON.parse(spawnSync(process.execPath, [cli, "hook", "session-start"], { cwd, env, input: "{}", encoding: "utf8" }).stdout);

  const line = hook(clone).hookSpecificOutput.additionalContext;
  assert.match(line, /^Field Report is used for acme\/widget \(.+\), but this clone isn't registered, so it is off here\. Ask the developer/);
  for (const project of ["widget, base main", "widget-release, base release"]) assert.ok(line.includes(project), project);
  assert.ok(line.endsWith(`fr project add <id> --repo '${await realpath(clone)}' --github acme/widget --base <base>. Once it is registered, use the field-report skill.`), line);
  await exec("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: clone });
  const worktree = path.join(root, "clone-wt");
  await exec("git", ["worktree", "add", "-q", "-b", "side", worktree], { cwd: clone });
  assert.ok(hook(worktree).hookSpecificOutput.additionalContext.includes(`--repo '${await realpath(clone)}'`), "a worktree suggests its main clone");

  assert.match(hook(repo).hookSpecificOutput.additionalContext, /^Field Report is active for widget/, "a registered checkout is unchanged");
  assert.deepEqual(hook(other), {}, "an unrelated repository stays silent");
});

test("GitHub remotes parse from HTTPS and SSH, case-insensitively", () => {
  for (const url of ["https://github.com/Acme/Widget.git", "https://github.com/acme/widget", "git@github.com:ACME/widget.git", "ssh://git@github.com/acme/widget.git"]) assert.equal(githubSlug(url), "acme/widget", url);
  for (const url of ["https://gitlab.com/acme/widget.git", "", "/srv/git/widget.git"]) assert.equal(githubSlug(url), null, url);
});
