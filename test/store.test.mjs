import "./support/seats.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { branchKey, createStore } from "../src/store.mjs";

test("branch keys are reversible, collision-free file names", () => {
  for (const branch of ["main", "feat/x", "feat%2Fx", "a.b", "..", "release/1.2"]) {
    assert.equal(decodeURIComponent(branchKey(branch)), branch);
    assert.doesNotMatch(branchKey(branch), /[/.]/);
  }
  assert.notEqual(branchKey("feat/x"), branchKey("feat%2Fx"));
});

test("each branch of each project has its own append-only log", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-state-"));
  const store = createStore(root);
  await store.saveProject({ id: "sample", repoPath: root });
  await assert.rejects(store.saveProject({ id: "sample", repoPath: root }), /already exists/);
  await store.append("sample", "feat/a", { type: "decision", text: "Keep it small" });
  await store.append("sample", "feat/b", { type: "decision", text: "Other branch" });
  assert.deepEqual((await store.log("sample", "feat/a")).map((entry) => entry.text), ["Keep it small"]);
  assert.deepEqual(await store.log("sample", "never"), []);
  assert.deepEqual((await readdir(path.join(root, "branches", "sample"))).sort(), ["feat%2Fa.jsonl", "feat%2Fb.jsonl"]);
  await assert.rejects(store.append("sample", "feat/a", { type: "x" }, () => { throw new Error("refused under lock"); }), /refused under lock/);
  assert.equal((await store.log("sample", "feat/a")).length, 1, "a refused append writes nothing");
  const extra = await store.append("sample", "feat/a", { type: "review" }, (entries) => ({ seen: entries.length }));
  assert.equal(extra.seen, 1);
  await store.removeProject("sample");
  assert.deepEqual(await store.projects(), []);
  assert.deepEqual(await store.log("sample", "feat/a"), [], "removing a project removes its review records");
});

test("concurrent appends serialize under the lock", async () => {
  const store = createStore(await mkdtemp(path.join(os.tmpdir(), "fr-lock-")));
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => store.append("p", "b", { type: "n", index }, (entries) => ({ before: entries.length }))));
  assert.deepEqual(results.map((entry) => entry.before).sort(), [0, 1, 2, 3, 4, 5]);
});

test("a brief's prompt is written beside the state with a suggested output path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-brief-"));
  const files = await createStore(root).writePrompt("abc12345", "Review this");
  assert.equal(files.prompt, path.join(root, "briefs", "abc12345.md"));
  assert.equal(files.output, path.join(root, "briefs", "abc12345.out"));
  assert.equal(await readFile(files.prompt, "utf8"), "Review this");
});

test("projects send todos to GitHub Issues by default, or to another service with a free-text reference", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-todos-"));
  const store = createStore(root);
  assert.deepEqual((await store.saveProject({ id: "sample", label: "Sample", repoPath: root, githubRepo: "owner/sample" })).todos, { service: "github", reference: null });
  assert.deepEqual((await store.updateProject("sample", { todos: { service: "linear", reference: "ENG, label agent-todo" } })).todos, { service: "linear", reference: "ENG, label agent-todo" });
  assert.deepEqual((await store.updateProject("sample", { baseBranch: "develop" })).todos, { service: "linear", reference: "ENG, label agent-todo" }, "other updates keep the todo destination");
  assert.deepEqual((await store.updateProject("sample", { todos: { reference: "OPS" } })).todos, { service: "linear", reference: "OPS" });
  assert.deepEqual((await store.updateProject("sample", { todos: { clearReference: true } })).todos, { service: "linear", reference: null });
  assert.deepEqual((await store.updateProject("sample", { todos: { reference: "ENG" } })).todos, { service: "linear", reference: "ENG" });
  assert.deepEqual((await store.updateProject("sample", { todos: { service: "notion" } })).todos, { service: "notion", reference: null }, "changing the service drops the old reference");
  await assert.rejects(store.updateProject("sample", { todos: { service: "af" } }), /Todos must be github, linear, notion, ref/);
  await assert.rejects(store.updateProject("sample", { todos: { reference: "x", clearReference: true } }), /not both/);
  await assert.rejects(store.updateProject("sample", { todos: { reference: "todo\nTodos: elsewhere" } }), /control characters or line breaks/);
});

test("each project has a plan home: repo by default, or a service with an optional reference", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-plans-"));
  const store = createStore(root);
  assert.deepEqual((await store.saveProject({ id: "sample", label: "Sample", repoPath: root })).plans, { service: "repo", reference: null });
  assert.deepEqual((await store.updateProject("sample", { plans: { service: "notion", reference: "Plans DB" } })).plans, { service: "notion", reference: "Plans DB" });
  assert.deepEqual((await store.updateProject("sample", { plans: { service: "ref" } })).plans, { service: "ref", reference: null });
  await assert.rejects(store.updateProject("sample", { plans: { service: "jira" } }), /Plan home must be repo, linear, notion, ref/);
  await assert.rejects(store.updateProject("sample", { plans: { service: "repo", reference: "x" } }), /takes no reference/);
  assert.equal(JSON.parse(await readFile(path.join(root, "projects", "sample.json"), "utf8")).plans.service, "ref");
});
