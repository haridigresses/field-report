import "./support/seats.mjs";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { branchKey, createStore, decodeBranchKey, describePlans, describeTodos, plansFor, todosFor } from "../src/store.mjs";

test("branchKey reversibly encodes arbitrary git branch names including slashes and dots", () => {
  for (const name of ["feat/rebuild", "fix/v1.2.3/foo..bar", "release%20candidate"]) {
    const key = branchKey(name);
    assert.equal(key.includes("/"), false);
    assert.equal(key.includes(".."), false);
    assert.equal(decodeBranchKey(key), name);
  }
});

test("store manages projects, branch reviews, decisions, dispositions, briefs, and fail-closed JSONL", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore(root);

  const project = await store.saveProject({ id: "sample", label: "Sample", repoPath: root, githubRepo: "owner/sample" });
  assert.equal(project.schemaVersion, 3);
  assert.deepEqual(project.todos, { service: "github", reference: null });
  assert.deepEqual(project.plans, { service: "repo", reference: null });
  await assert.rejects(store.saveProject({ id: "dup", label: "Dup", repoPath: root }), /already registered under project sample/);

  const updated = await store.updateProject("sample", { baseBranch: "develop", todos: { service: "linear", reference: "ENG" }, plans: { service: "ref", reference: "Specs" } });
  assert.equal(updated.baseBranch, "develop");
  assert.equal(describeTodos(todosFor(updated), updated), "Linear: ENG, through this host's Linear MCP connector");
  assert.equal(describePlans(plansFor(updated)), "Ref: Specs, through this host's Ref MCP connector");

  // Decisions (R6)
  const d1 = await store.addDecision("sample", "feat/x", { text: "Keep SQLite local" });
  assert.equal(d1.count, 1);
  assert.deepEqual((await store.decisions("sample", "feat/x")).map((d) => d.text), ["Keep SQLite local"]);

  // Idempotent unrecorded brief retry on same (role, head, model) (F1 1aab946)
  const b1 = await store.addBrief("sample", "feat/x", { kind: "mrr", role: "design", head: "a".repeat(40), baseHead: "b".repeat(40), model: "grok-4.6" });
  const b2 = await store.addBrief("sample", "feat/x", { kind: "mrr", role: "design", head: "a".repeat(40), baseHead: "b".repeat(40), model: "grok-4.6" });
  assert.equal(b1.id, b2.id);

  // Finding IDs assigned only to MRR reviews
  const crrRes = await store.addReview("sample", "feat/x", { runId: "crr-1", kind: "crr", role: "crr", tree: "c".repeat(40), verdict: "NO_GO", findings: ["Gap"], unresolved: [] });
  assert.deepEqual(crrRes.assignedFindingIds, []);
  const mrrRes = await store.addReview("sample", "feat/x", { runId: b1.id, kind: "mrr", role: "design", head: "a".repeat(40), verdict: "NO_GO", findings: ["Defect 1"], unresolved: ["Unresolved 2"] });
  assert.deepEqual(mrrRes.assignedFindingIds, ["F1", "F2"]);

  // Re-briefing or re-recording recorded (role, head) fails
  await assert.rejects(store.addBrief("sample", "feat/x", { kind: "mrr", role: "design", head: "a".repeat(40), baseHead: "b".repeat(40), model: "grok-4.6" }), /already recorded/);
  await assert.rejects(store.addReview("sample", "feat/x", { runId: b1.id, kind: "mrr", role: "design", head: "a".repeat(40), verdict: "GO", findings: [], unresolved: [] }), /recorded only once/);

  // L4: Dispositions require non-empty --actor (no agent-name blocklist, matching 1c0de7a)
  await assert.rejects(store.addDisposition("sample", "feat/x", { findingId: "F1", reason: "ok", actor: "   " }), /Acceptance actor/);
  await assert.rejects(store.addDisposition("sample", "feat/x", { findingId: "F99", reason: "ok", actor: "hari" }, { validFindingIds: new Set(["F1", "F2"]) }), /Unknown MRR finding F99/);
  const disp = await store.addDisposition("sample", "feat/x", { findingId: "F1", reason: "Accepted edge", actor: "hari" }, { validFindingIds: new Set(["F1", "F2"]) });
  assert.equal(disp.actor, "hari");
  assert.equal("saveReport" in store, false, "L4: reports/*.md dropped");

  // R12 & L6: removeProject refuses when branches OR captured prompts exist unless withReviews: true is passed
  await assert.rejects(store.removeProject("sample"), /has 1 reviewed branch \(feat\/x\).*Pass --with-reviews to confirm/);
  await assert.rejects(store.removeProject("sample", { withReviews: true, expectedBranches: 0 }), /now has 1 reviewed branches, not 0/);

  // Corrupt JSONL fails closed (F1 54948d7)
  await appendFile(path.join(root, "branches", "sample", `${branchKey("feat/x")}.jsonl`), "{corrupt json\n");
  await assert.rejects(store.reviews("sample", "feat/x"), /Corrupt JSONL record/);

  const removed = await store.removeProject("sample", { withReviews: true, expectedBranches: 1 });
  assert.deepEqual(removed, { project: "sample", branches: ["feat/x"], promptSessions: 0 });
  await assert.rejects(store.project("sample"), /Unknown project/);

  // L6: project with captured prompts (and 0 reviewed branches) also requires --with-reviews, and prompt JSONL fails closed on corruption
  await store.saveProject({ id: "prompts-only", label: "Prompts Only", repoPath: path.join(root, "subrepo") });
  await store.appendPrompt("prompts-only", { host: "claude", sessionId: "sess-1", prompt: "hello" });
  await appendFile(path.join(root, "prompts", "prompts-only", "sess-1.jsonl"), "{corrupt prompt json\n");
  await assert.rejects(store.prompts("prompts-only", "sess-1"), /Corrupt JSONL record/);
  await assert.rejects(store.promptSessions("prompts-only"), /Corrupt JSONL record/);
  await assert.rejects(store.removeProject("prompts-only"), /has 1 captured prompt session.*Pass --with-reviews to confirm/);
  const removedPrompts = await store.removeProject("prompts-only", { withReviews: true });
  assert.deepEqual(removedPrompts, { project: "prompts-only", branches: [], promptSessions: 1 });
});

test("prompt store enforces 14-day per-record retention on reads/writes, prunes inside active sessions, and validates project atomically", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-store-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore(root);
  await store.saveProject({ id: "sample", label: "Sample", repoPath: root });

  await assert.rejects(store.appendPrompt("nonexistent", { host: "claude", sessionId: "s1", prompt: "orphan" }), /Unknown project: nonexistent/);

  const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
  await store.appendPrompt("sample", { host: "claude", sessionId: "stale-session", ts: twentyDaysAgo.toISOString(), prompt: "old prompt" });
  const staleFile = path.join(root, "prompts", "sample", "stale-session.jsonl");
  await utimes(staleFile, twentyDaysAgo, twentyDaysAgo);

  // Even before another write prunes disk files, reads filter out >14d prompt records
  await store.appendPrompt("sample", { host: "claude", sessionId: "long-lived", ts: twentyDaysAgo.toISOString(), prompt: "expired prompt in active session" });
  assert.deepEqual(await store.prompts("sample", "long-lived"), []);
  assert.deepEqual(await store.promptSessions("sample"), []);

  // Appending a fresh prompt to long-lived prunes both the expired sibling file AND the expired line inside long-lived.jsonl
  await store.appendPrompt("sample", { host: "claude", sessionId: "long-lived", prompt: "new prompt" });
  const oversized = await store.appendPrompt("sample", { host: "claude", sessionId: "long-lived", prompt: "p".repeat(120_000) });
  assert.ok(oversized.prompt.length <= 100_000);
  await assert.rejects(readFile(staleFile, "utf8"), (err) => err.code === "ENOENT");
  const rawActiveLines = (await readFile(path.join(root, "prompts", "sample", "long-lived.jsonl"), "utf8")).trim().split("\n");
  assert.equal(rawActiveLines.length, 2, "expired >14d line inside active session file was pruned on write");
  assert.equal((await store.prompts("sample", "long-lived")).length, 2);
});
