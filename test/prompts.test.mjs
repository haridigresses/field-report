import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildUserContract, capturePromptFromHook, formatCappedPrompts, readConfiguredProjects, resolveEnvSessionId } from "../src/prompts.mjs";
import * as repositoryModule from "../src/repository.mjs";
import { createStore } from "../src/store.mjs";

const exec = promisify(execFile);

test("R8: resolveEnvSessionId follows exact verified priority order", () => {
  const full = {
    FR_SESSION_ID: "fr-1",
    CODEX_THREAD_ID: "codex-thread",
    CODEX_SESSION_ID: "codex-session",
    CLAUDE_CODE_SESSION_ID: "claude-session",
    CURSOR_CONVERSATION_ID: "cursor-conv",
    ANTIGRAVITY_CONVERSATION_ID: "agy-conv"
  };
  assert.equal(resolveEnvSessionId(full), "fr-1");
  const { FR_SESSION_ID: _1, ...noFr } = full;
  assert.equal(resolveEnvSessionId(noFr), "codex-thread");
  const { CODEX_THREAD_ID: _2, ...noThread } = noFr;
  assert.equal(resolveEnvSessionId(noThread), "codex-session");
  const { CODEX_SESSION_ID: _3, ...noCodex } = noThread;
  assert.equal(resolveEnvSessionId(noCodex), "claude-session");
  const { CLAUDE_CODE_SESSION_ID: _4, ...noClaude } = noCodex;
  assert.equal(resolveEnvSessionId(noClaude), "cursor-conv");
  const { CURSOR_CONVERSATION_ID: _5, ...onlyAgy } = noClaude;
  assert.equal(resolveEnvSessionId(onlyAgy), "agy-conv");
  assert.equal(resolveEnvSessionId({ CURSOR_TRACE_ID: "not-in-order" }), null);
});

test("R8: capturePromptFromHook ignores Codex subagent prompts (agent_id), deduplicates Antigravity PreInvocation, and never throws in buildUserContract", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-prompts-wt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "wt");
  const other = path.join(root, "other");
  await exec("git", ["init", "-b", "main", repo]);
  await exec("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  await exec("git", ["-C", repo, "config", "user.name", "Test"]);
  await writeFile(path.join(repo, "README.md"), "init\n");
  await exec("git", ["-C", repo, "add", "README.md"]);
  await exec("git", ["-C", repo, "commit", "-m", "init"]);
  await exec("git", ["-C", repo, "worktree", "add", "-b", "feat/wt", wt]);
  await exec("git", ["init", "-b", "main", other]);

  const store = createStore(path.join(root, "state"));
  const project = await store.saveProject({ id: "app", label: "App", repoPath: repo });

  // Unregistered repo skipped
  const skipped = await capturePromptFromHook(JSON.stringify({ session_id: "s1", cwd: other, prompt: "ignore me" }), { store });
  assert.equal(skipped.captured, false);
  assert.equal(skipped.reason, "unregistered-repo");

  // Codex subagent prompt (agent_id present) skipped so delegated subagent prompts never enter prompt store
  const subagentRes = await capturePromptFromHook(JSON.stringify({ session_id: "s1", agent_id: "sub-99", cwd: repo, prompt: "Review diff as correctness" }), { store });
  assert.equal(subagentRes.captured, false);
  assert.equal(subagentRes.reason, "subagent-prompt");
  assert.equal((await store.prompts("app", "s1")).length, 0);

  // Reviewer subprocesses spawned by fr mrr/fr crr never pollute the user prompt store
  const revSubRes = await capturePromptFromHook(JSON.stringify({ session_id: "rev-1", cwd: repo, prompt: "Review diff" }), {
    store,
    env: { FR_REVIEWER_SUBPROCESS: "1" }
  });
  assert.equal(revSubRes.captured, false);
  assert.equal(revSubRes.reason, "reviewer-subprocess");

  // Antigravity PreInvocation deduplicates consecutive identical (conversationId, lastUserInput)
  const agyStep1 = await capturePromptFromHook(JSON.stringify({ hookEventName: "PreInvocation", conversationId: "agy-1", workspacePaths: [wt], lastUserInput: "Build PR 1" }), { store });
  const agyStep2 = await capturePromptFromHook(JSON.stringify({ hookEventName: "PreInvocation", conversationId: "agy-1", workspacePaths: [wt], lastUserInput: "Build PR 1" }), { store });
  assert.equal(agyStep1.captured, true);
  assert.equal(agyStep2.captured, false);
  assert.equal(agyStep2.reason, "duplicate-prompt");
  assert.equal((await store.prompts("app", "agy-1")).length, 1);

  // Non-Antigravity hosts do NOT drop deliberate repeated identical user messages (R8)
  await capturePromptFromHook(JSON.stringify({ session_id: "claude-dup", cwd: repo, prompt: "go ahead" }), { store });
  await capturePromptFromHook(JSON.stringify({ session_id: "claude-dup", cwd: repo, prompt: "go ahead" }), { store });
  assert.equal((await store.prompts("app", "claude-dup")).length, 2);

  // P5: Sessionless prompts are skipped instead of stored under "default"
  const sessionless = await capturePromptFromHook(JSON.stringify({ cwd: repo, prompt: "no session id" }), { store, env: {} });
  assert.equal(sessionless.captured, false);
  assert.equal(sessionless.reason, "missing-session-id");
  assert.equal((await store.prompts("app", "default")).length, 0);
  await assert.rejects(store.appendPrompt("app", { host: "claude", sessionId: "", prompt: "bad" }), /Session ID must be between 1 and 200 characters/);

  // P6: Devin prompt-submit records host: "devin" (via explicit --host or Devin env/payload markers)
  await capturePromptFromHook(JSON.stringify({ session_id: "devin-s1", cwd: repo, prompt: "Devin via flag" }), { store, host: "devin" });
  await capturePromptFromHook(JSON.stringify({ session_id: "devin-s2", cwd: repo, prompt: "Devin via env" }), { store, env: { DEVIN_MODEL: "swe-1.6" } });
  assert.equal((await store.prompts("app", "devin-s1"))[0].host, "devin");
  assert.equal((await store.prompts("app", "devin-s2"))[0].host, "devin");

  // Session s1 prompts captured; session s2 isolated
  await capturePromptFromHook(JSON.stringify({ session_id: "s1", cwd: repo, prompt: "Build feature X" }), { store });
  await capturePromptFromHook(JSON.stringify({ session_id: "s1", cwd: repo, prompt: "Actually drop Y, keep X simple" }), { store });
  await capturePromptFromHook(JSON.stringify({ session_id: "s2", cwd: repo, prompt: "Unrelated refactor Z" }), { store });

  const contract = await buildUserContract({
    store,
    project,
    env: { FR_SESSION_ID: "s1" },
    brr: { source: "docs/plans/x.md", text: "Explicitly supplied plan" }
  });
  assert.equal(contract.sessionId, "s1");
  assert.equal(contract.promptCount, 2);
  assert.equal(contract.hasBrr, true);
  assert.match(contract.text, /### Plan document \(--brr — context, not hook-verified user words\)\n/);
  assert.doesNotMatch(contract.text, /SIGNED-OFF BRR PLAN/);
  assert.match(contract.text, /A single session's prompts may cover multiple branches or PRs\./, "P1: neutral multi-branch wording");
  assert.doesNotMatch(contract.text, /do NOT flag asks/, "P1: no instruction to ignore deferred asks");
  assert.match(contract.text, /Actually drop Y, keep X simple/);
  assert.doesNotMatch(contract.text, /Unrelated refactor Z/);

  // R8: Missing session ID or zero captured prompts NEVER throws — emits limitation note instead!
  const noSessionContract = await buildUserContract({
    store,
    project,
    env: {},
    decisions: [{ text: "Keep SQLite" }]
  });
  assert.equal(noSessionContract.promptCount, 0);
  assert.match(noSessionContract.text, /LIMITATION: NO HOOK-CAPTURED USER PROMPTS/);
  assert.match(noSessionContract.text, /fr decide/);

  const unknownSessionContract = await buildUserContract({
    store,
    project,
    sessionId: "devin-no-prompts-yet"
  });
  assert.equal(unknownSessionContract.promptCount, 0);
  assert.match(unknownSessionContract.text, /No hook-captured user prompts were found for session 'devin-no-prompts-yet'/);

  // L5: detectRepoBrr and verifyBrrAtBaseHead are removed; readMergeRules returns null only on ENOENT and throws on I/O errors
  assert.equal("detectRepoBrr" in repositoryModule, false);
  assert.equal("verifyBrrAtBaseHead" in repositoryModule, false);
  assert.equal(await repositoryModule.readMergeRules(other), null);
  await mkdir(path.join(other, "merge-ready-review.md"));
  await assert.rejects(repositoryModule.readMergeRules(other), (err) => err.code === "EISDIR");

  // strict: true propagates corrupt project JSON (F1 4be17e4)
  await writeFile(path.join(store.root, "projects", "broken.json"), "{bad");
  await assert.rejects(readConfiguredProjects(store.root, { strict: true }));
});

test("formatCappedPrompts preserves initial framing and newest pivots within byte budget even when prompt 1 exceeds budget", () => {
  const entries = [
    { ts: "2026-11-27T01:00:00Z", prompt: "Initial goal: build clean loop" },
    { ts: "2026-11-27T01:05:00Z", prompt: "middle ".repeat(400) },
    { ts: "2026-11-27T01:10:00Z", prompt: "Final pivot: drop --next" }
  ];
  const capped = formatCappedPrompts(entries, 600);
  assert.ok(Buffer.byteLength(capped, "utf8") <= 600);
  assert.match(capped, /Initial goal: build clean loop/);
  assert.match(capped, /Final pivot: drop --next/);

  const hugeFirst = [
    { ts: "2026-11-27T01:00:00Z", prompt: `Huge pasted spec: ${"x".repeat(5_000)}` },
    { ts: "2026-11-27T01:05:00Z", prompt: "Critical user pivot: skip PR 2 for now" }
  ];
  const cappedHugeFirst = formatCappedPrompts(hugeFirst, 800);
  assert.ok(Buffer.byteLength(cappedHugeFirst, "utf8") <= 800);
  assert.match(cappedHugeFirst, /Huge pasted spec:/);
  assert.match(cappedHugeFirst, /Critical user pivot: skip PR 2 for now/);
});
