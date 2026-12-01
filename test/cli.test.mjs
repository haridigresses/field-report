import "./seats-config.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");
const git = (args, cwd) => exec("git", args, { cwd });

async function fr(args, cwd, state) {
  return (await exec(process.execPath, [cli, ...args], { cwd, env: { ...process.env, FIELD_REPORT_STATE_ROOT: state } })).stdout;
}
// A failing fr call's combined output, for asserting on BLOCKED and errors.
async function frFails(args, cwd, state) {
  try { await fr(args, cwd, state); } catch (error) { return `${error.stdout}${error.stderr}`; }
  throw new Error(`fr ${args.join(" ")} succeeded`);
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-cli-"));
  const repo = path.join(root, "repo"), origin = path.join(root, "origin.git"), state = path.join(root, "state");
  await git(["init", "-q", "-b", "main", repo]);
  await git(["config", "user.email", "fr-test@example.invalid"], repo);
  await git(["config", "user.name", "Field Report Test"], repo);
  await writeFile(path.join(repo, "README.md"), "test\n");
  await git(["add", "README.md"], repo);
  await git(["commit", "-q", "-m", "initial"], repo);
  await git(["clone", "-q", "--bare", repo, origin]);
  await git(["remote", "add", "origin", origin], repo);
  await git(["fetch", "-q", "origin"], repo);
  await fr(["project", "add", "sample", "--repo", repo], repo, state);
  return { root, repo, state };
}

async function commit(repo, file, content, message) {
  await writeFile(path.join(repo, file), content);
  await git(["add", file], repo);
  await git(["commit", "-q", "-m", message], repo);
  return (await git(["rev-parse", "HEAD"], repo)).stdout.trim();
}

async function feature({ repo }) {
  await git(["checkout", "-q", "-b", "feature"], repo);
  return commit(repo, "README.md", "feature\n", "Add the feature\n\nBody explains why.");
}

function envelope(verdict = "GO", extras = {}) {
  return {
    verdict, findings: [], unresolved: [], questions: [], summary: "Reviewed",
    scores: { mergeReadiness: 90, structuralRisk: 10, implementationQuality: 80, evidenceConfidence: 90, outcomeConfidence: 80 },
    simplerPath: "None found.",
    ...extras
  };
}

const briefIds = (output) => Object.fromEntries([...output.matchAll(/^(\w+): brief (\w+)/gm)].map((match) => [match[1], match[2]]));

async function recordMrr(ctx, briefId, value) {
  const file = path.join(ctx.root, `${briefId}.json`);
  await writeFile(file, JSON.stringify(value));
  return fr(["mrr", "--record", file, "--brief", briefId], ctx.repo, ctx.state);
}

test("a repository registers once, worktrees included, and other checkouts are not projects", async () => {
  const ctx = await fixture();
  const worktree = path.join(ctx.root, "wt");
  await git(["worktree", "add", "-q", "-b", "wt", worktree], ctx.repo);
  assert.match(await frFails(["project", "add", "again", "--repo", worktree], ctx.repo, ctx.state), /already registered as project sample/);
  assert.match(await fr(["project", "list"], ctx.repo, ctx.state), /^sample\tmain\t.*\ttodos:github\tplans:repo$/m);
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), "fr-other-"));
  await git(["init", "-q", elsewhere]);
  assert.match(await frFails(["status"], elsewhere, ctx.state), /No Field Report project matches this checkout/);
  assert.match(await fr(["status"], worktree, ctx.state), /^sample wt at/m, "a worktree belongs to its repository's project");
});

test("CRR briefs the staged tree, records against it, and never touches the MRR gate", async () => {
  const ctx = await fixture();
  await feature(ctx);
  assert.match(await frFails(["crr"], ctx.repo, ctx.state), /needs a staged diff/);
  await writeFile(path.join(ctx.repo, "README.md"), "staged\n");
  await git(["add", "README.md"], ctx.repo);
  const tree = (await git(["write-tree"], ctx.repo)).stdout.trim();
  const output = await fr(["crr"], ctx.repo, ctx.state);
  assert.match(output, new RegExp(`CRR of the staged tree ${tree.slice(0, 12)} on feature`));
  const { crr: id } = briefIds(output);
  assert.doesNotMatch(output, /launch:/, "CRR without --model leaves the launch to the agent");
  const prompt = await readFile(path.join(ctx.state, "briefs", `${id}.md`), "utf8");
  assert.match(prompt, /You don't need to run git/);
  assert.match(prompt, /```diff\ndiff --git a\/README\.md b\/README\.md\n[\s\S]*-feature\n\+staged\n```/, "the staged change, HEAD..tree, is in the brief");
  assert.doesNotMatch(prompt, /git diff --no-ext-diff/);
  assert.match(prompt, /ask whether it should exist before asking whether it is built correctly/);
  const file = path.join(ctx.root, "crr.json");
  await writeFile(file, `Reviewed the staged tree.\n\n${JSON.stringify(envelope("NO_GO", { findings: ["Gap the author should fix"] }))}\n`);
  assert.match(await fr(["crr", "--record", file], ctx.repo, ctx.state), /Recorded crr NO_GO by unspecified/, "CRR records without a model");
  assert.match(await frFails(["crr", "--record", file, "--brief", id, "--model", "x"], ctx.repo, ctx.state), /already recorded/);
  let status = await fr(["status"], ctx.repo, ctx.state);
  assert.match(status, new RegExp(`CRR: NO_GO by unspecified on staged tree ${tree.slice(0, 12)}.*Gap the author should fix`));
  const named = briefIds(await fr(["crr", "--model", "any-local-model"], ctx.repo, ctx.state)).crr;
  assert.match(await fr(["crr", "--record", file, "--brief", named], ctx.repo, ctx.state), /Recorded crr NO_GO by any-local-model/);
  status = await fr(["status"], ctx.repo, ctx.state);
  assert.match(status, new RegExp(`CRR: NO_GO by any-local-model on staged tree ${tree.slice(0, 12)}`));
  assert.match(status, /MRR: BLOCKED\n- missing correctness review\n- missing design review\n- missing intent review/);
  assert.doesNotMatch(status, /missing crr/);
  const configured = await fr(["crr", "--model", "claude-opus-5-5"], ctx.repo, ctx.state);
  assert.match(configured, /launch: export FIELD_REPORT_REVIEW=1 && cd '.*' && claude --print .*--allowedTools "Read,Grep,Glob,Bash\(git diff [^"]*\)" /);
});

test("MRR briefs every seat; the intent seat carries commits, notes, the plan, and decisions", async () => {
  const ctx = await fixture();
  await feature(ctx);
  assert.match(await fr(["decide", "Removing", "a", "project", "deletes", "its", "history"], ctx.repo, ctx.state), /Recorded a decision on feature/);
  const plan = path.join(ctx.root, "plan.md");
  await writeFile(path.join(plan), "# Plan\nArc one ships the CLI.\n");
  const output = await fr(["mrr", "--notes", "Only the CLI changes", "--brr", plan], ctx.repo, ctx.state);
  const ids = briefIds(output);
  assert.deepEqual(Object.keys(ids), ["correctness", "design", "intent"]);
  assert.equal((output.match(/^  launch: /gm) || []).length, 3);
  assert.match(output, new RegExp(`launch: export FIELD_REPORT_REVIEW=1 && cd '[^']+' && claude --print .*--allowedTools "Read,Grep,Glob,Bash\\(git diff [^"]*\\)" .* < '[^']+${ids.intent}\\.md' > '[^']+${ids.intent}\\.out'`));
  assert.match(output, /other correctness models, if this one cannot start: gpt-5\.6-sol/);
  const intent = await readFile(path.join(ctx.state, "briefs", `${ids.intent}.md`), "utf8");
  assert.match(intent, /```diff\ndiff --git a\/README\.md b\/README\.md\n[\s\S]*-test\n\+feature\n```/, "MRR carries base..head");
  for (const expected of [/Commit messages:\n- \w+ Add the feature\n  Body explains why\./, /Author's notes:\nOnly the CLI changes/, /Arc one ships the CLI/, /- Removing a project deletes its history/, new RegExp(`briefId="${ids.intent}"`)]) assert.match(intent, expected);
  const design = await readFile(path.join(ctx.state, "briefs", `${ids.design}.md`), "utf8");
  assert.match(design, /- Removing a project deletes its history/);
  assert.doesNotMatch(design, /Commit messages|Author's notes/);
  assert.match(await frFails(["mrr", "--model", "x"], ctx.repo, ctx.state), /add --seat/);
  assert.match(await frFails(["mrr", "--seat", "design", "--model", "not-listed"], ctx.repo, ctx.state), /not a design model/);
});

test("recording settles a seat once per head; a user's acceptance or a newer head clears a NO_GO", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  const ambiguous = path.join(ctx.root, "plain.json");
  await writeFile(ambiguous, JSON.stringify(envelope()));
  assert.match(await frFails(["mrr", "--record", ambiguous], ctx.repo, ctx.state), /Several MRR briefs are open.*pass --brief/);
  assert.match(await fr(["mrr", "--record", ambiguous, "--seat", "correctness"], ctx.repo, ctx.state), /Recorded correctness GO/);
  await recordMrr(ctx, ids.design, { ...envelope(), briefId: ids.design });
  assert.match(await recordMrr(ctx, ids.intent, envelope("NO_GO", { findings: ["Unlikely edge"], questions: ["Keep history on removal?"] })), /Finding IDs: F1\./);
  assert.match(await frFails(["mrr", "--seat", "intent"], ctx.repo, ctx.state), /intent already reviewed this head \(NO_GO\)/);
  assert.match(await frFails(["mrr"], ctx.repo, ctx.state), /Every seat already reviewed/);
  const blocked = await frFails(["gate", "open"], ctx.repo, ctx.state);
  assert.match(blocked, /open gate at \w+: BLOCKED\n- intent NO_GO on this head.*F1: Unlikely edge/);
  assert.match(blocked, /intent asks the user: Keep history on removal\?/);
  assert.match(await frFails(["accept", "--finding", "F1", "--reason", "Fails safe"], ctx.repo, ctx.state), /Specify --actor/);
  assert.match(await frFails(["accept", "--finding", "F9", "--reason", "x", "--actor", "user"], ctx.repo, ctx.state), /Unknown MRR finding/);
  await fr(["accept", "--finding", "F1", "--reason", "Fails safe", "--actor", "user"], ctx.repo, ctx.state);
  const ready = await fr(["gate", "open"], ctx.repo, ctx.state);
  assert.match(ready, /READY on this HEAD/);
  assert.equal(JSON.parse(await readFile(path.join(ctx.state, "briefs", `${ids.intent}.out`), "utf8")).findings[0], "Unlikely edge", "the raw output is kept beside the brief");
  assert.doesNotMatch(await readFile(path.join(ctx.state, "branches", "sample", "feature.jsonl"), "utf8"), /sourceText/);
  assert.match(ready, /intent F1 accepted by user: Fails safe/);

  // A newer commit carries the GOs; a rerun lists the accepted finding as settled.
  await commit(ctx.repo, "next.txt", "next\n", "Follow-up");
  const rerun = briefIds(await fr(["mrr", "--seat", "intent"], ctx.repo, ctx.state)).intent;
  assert.match(await readFile(path.join(ctx.state, "briefs", `${rerun}.md`), "utf8"), /accepted by the user; don't re-raise them:\n- F1: Unlikely edge/);
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY \(carried; not reviewed on this HEAD by: correctness, design, intent; rerun them before opening a pull request\)/);
  await writeFile(path.join(ctx.repo, "dirty.txt"), "x\n");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /BLOCKED\n- checkout has uncommitted changes/);
});

test("a seat rerun after a fix verifies that seat's own open findings", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  await recordMrr(ctx, ids.correctness, envelope("NO_GO", { findings: ["Real bug"] }));
  await commit(ctx.repo, "fix.txt", "fix\n", "Fix the bug");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /correctness NO_GO at \w+; rerun this seat after the fix: F1: Real bug/);
  const rerun = briefIds(await fr(["mrr", "--seat", "correctness"], ctx.repo, ctx.state));
  assert.match(await readFile(path.join(ctx.state, "briefs", `${rerun.correctness}.md`), "utf8"), /open findings from an earlier head[\s\S]*- F1: Real bug/);
});

test("review state is keyed to the branch, and a reused branch name gets no carried reviews after a merge", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  for (const role of ["correctness", "design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY on this HEAD/);
  await git(["checkout", "-q", "-b", "other", "main"], ctx.repo);
  await commit(ctx.repo, "other.txt", "other\n", "Other work");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /missing correctness review/);

  // Merge feature into main, then reuse the branch name for new work.
  await git(["checkout", "-q", "main"], ctx.repo);
  await git(["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"], ctx.repo);
  await git(["push", "-q", "origin", "main"], ctx.repo);
  await git(["fetch", "-q", "origin"], ctx.repo);
  await git(["branch", "-q", "-D", "feature"], ctx.repo);
  await git(["checkout", "-q", "-b", "feature"], ctx.repo);
  await commit(ctx.repo, "again.txt", "again\n", "New work on a reused name");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /missing correctness review/);
});

test("flags are checked: unknown ones, --flag=value, and a missing value are errors", async () => {
  const ctx = await fixture();
  await feature(ctx);
  assert.match(await frFails(["mrr", "--seat=intent"], ctx.repo, ctx.state), /Write --seat <value>, not --seat=intent/);
  assert.match(await frFails(["project", "update", "sample", "--branch", "main"], ctx.repo, ctx.state), /Unknown flag --branch for fr project; it takes --repo/);
  assert.match(await frFails(["project", "update", "sample", "--base"], ctx.repo, ctx.state), /Specify --base <value>/);
  assert.match(await frFails(["ui", "--port"], ctx.repo, ctx.state), /Specify --port <value>/);
  assert.match(await frFails(["status", "--verbose"], ctx.repo, ctx.state), /Unknown flag --verbose for fr status$/m);
  assert.match(await fr(["project", "update", "sample", "--base", "develop", "--clear-todos-reference"], ctx.repo, ctx.state), /Updated project sample/);
  assert.match(await fr(["project", "update", "sample", "--label", "update"], ctx.repo, ctx.state), /Updated project sample/, "a value equal to a positional is still a value");
  assert.match(await fr(["project", "list"], ctx.repo, ctx.state), /^sample\tdevelop/m);
});

test("briefing a seat or a staged tree again reuses its open brief", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const first = briefIds(await fr(["mrr", "--seat", "intent"], ctx.repo, ctx.state)).intent;
  const again = await fr(["mrr", "--seat", "intent"], ctx.repo, ctx.state);
  assert.match(again, new RegExp(`^intent: brief ${first} \\(already open; prompt refreshed\\)`, "m"));
  assert.match(again, /launch: /);
  await fr(["mrr", "--seat", "intent", "--notes", "Added later"], ctx.repo, ctx.state);
  assert.match(await readFile(path.join(ctx.state, "briefs", `${first}.md`), "utf8"), /Author's notes:\nAdded later/, "a reused brief's prompt picks up new notes");
  assert.notEqual(briefIds(await fr(["mrr", "--seat", "intent", "--model", "claude-fable-5-1"], ctx.repo, ctx.state)).intent, first, "another model is another brief");
  await writeFile(path.join(ctx.repo, "README.md"), "staged\n");
  await git(["add", "README.md"], ctx.repo);
  const crr = briefIds(await fr(["crr"], ctx.repo, ctx.state)).crr;
  assert.equal(briefIds(await fr(["crr"], ctx.repo, ctx.state)).crr, crr);
  // Two open CRR briefs on one tree: recording without --brief refuses to guess.
  const second = briefIds(await fr(["crr", "--model", "other-model"], ctx.repo, ctx.state)).crr;
  const plain = path.join(ctx.root, "plain-crr.json");
  await writeFile(plain, JSON.stringify(envelope()));
  assert.match(await frFails(["crr", "--record", plain, "--model", "m"], ctx.repo, ctx.state), /Several CRR briefs are open at \w+ with staged tree \w+ .*pass --brief/);
  await fr(["crr", "--record", plain, "--brief", second], ctx.repo, ctx.state);
  const file = path.join(ctx.root, "crr.json");
  await writeFile(file, JSON.stringify(envelope()));
  await fr(["crr", "--record", file, "--model", "m"], ctx.repo, ctx.state);
  assert.notEqual(briefIds(await fr(["crr"], ctx.repo, ctx.state)).crr, crr, "a recorded brief is not reused");
  // A brief binds to its staged tree: after restaging, the old brief is not found.
  await writeFile(path.join(ctx.repo, "README.md"), "restaged\n");
  await git(["add", "README.md"], ctx.repo);
  assert.match(await frFails(["crr", "--record", file, "--model", "m"], ctx.repo, ctx.state), /No unrecorded crr brief for feature at \w+ with staged tree \w+/);
});

test("an oversized diff is left out of the brief in favor of the git command, and a refresh rebuilds the diff", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const id = briefIds(await fr(["mrr", "--seat", "design"], ctx.repo, ctx.state)).design;
  const prompt = path.join(ctx.state, "briefs", `${id}.md`);
  await writeFile(prompt, "stale\n");
  await fr(["mrr", "--seat", "design"], ctx.repo, ctx.state);
  assert.match(await readFile(prompt, "utf8"), /```diff\ndiff --git a\/README\.md/, "reusing the brief rewrites its diff");

  await commit(ctx.repo, "big.txt", `${"x".repeat(99)}\n`.repeat(9000), "Add a large file");
  const output = await fr(["mrr", "--seat", "design"], ctx.repo, ctx.state);
  assert.match(output, /diff: too large to embed \(\d+ KB\); the prompt gives the git diff command instead/);
  const big = await readFile(path.join(ctx.state, "briefs", `${briefIds(output).design}.md`), "utf8");
  assert.match(big, /The diff is too large to include here\. Inspect it with this read-only command:\ngit diff --no-ext-diff --no-textconv \w{40} \w{40} --/);
  assert.doesNotMatch(big, /```diff/);
  assert.ok(big.length < 20_000);
});

test("the return contract comes before the diff, and --record stores the model that ran if the seat lists it", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  const prompt = await readFile(path.join(ctx.state, "briefs", `${ids.design}.md`), "utf8");
  assert.ok(prompt.indexOf("Return only one JSON object") < prompt.indexOf("```diff"), "contract first");
  assert.match(prompt, /```\n\nReminder: return only the JSON object described above, with briefId="\w+"\.\n$/, "a one-line reminder ends the brief");
  const file = path.join(ctx.root, "intent.json");
  await writeFile(file, JSON.stringify(envelope()));
  assert.match(await frFails(["mrr", "--record", file, "--brief", ids.intent, "--model", "gpt-6-astra"], ctx.repo, ctx.state), /gpt-6-astra is not a intent model \(valid: claude-opus-5-5, claude-fable-5-1, claude-fable-5\)/);
  assert.match(await fr(["mrr", "--record", file, "--brief", ids.intent, "--model", "claude-fable-5"], ctx.repo, ctx.state), /Recorded intent GO by claude-fable-5/);
  assert.match(await fr(["mrr", "--record", file, "--brief", ids.design], ctx.repo, ctx.state), /Recorded design GO by grok-4\.6/, "without --model, the brief's model");
});

test("gate open notes a missing CRR without blocking, briefs label decisions as claims, and a missing origin is explained", async () => {
  const ctx = await fixture();
  await feature(ctx);
  await fr(["decide", "Keep it small"], ctx.repo, ctx.state);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  const prompt = await readFile(path.join(ctx.state, "briefs", `${ids.design}.md`), "utf8");
  assert.match(prompt, /Decisions recorded by the agent for this branch\. Check them against the change; they never put any part of the diff out of review:\n- Keep it small/);
  assert.doesNotMatch(prompt, /settled|re-litigate/);
  for (const role of ["correctness", "design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  const open = await fr(["gate", "open"], ctx.repo, ctx.state);
  assert.match(open, /READY on this HEAD/);
  assert.match(open, /- no CRR recorded on this branch \(this does not block\)/);
  await git(["remote", "remove", "origin"], ctx.repo);
  assert.match(await frFails(["mrr"], ctx.repo, ctx.state), /fr: MRR needs origin\/main to compare against: add an origin remote and run git fetch$/m);
});

