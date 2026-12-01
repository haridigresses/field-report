import "./seats-config.mjs";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");
const git = (args, cwd) => exec("git", args, { cwd });

// A stand-in gh: pr list prints <root>/prs.json (or no PRs), FAKE_GH_FAIL makes
// it fail, and anything else is unsupported.
const fakeBin = await mkdtemp(path.join(os.tmpdir(), "fr-fake-gh-"));
await writeFile(path.join(fakeBin, "gh"), `#!/bin/sh
if [ -n "$FAKE_GH_FAIL" ]; then echo "gh: not signed in" >&2; exit 1; fi
if [ "$1 $2" = "pr list" ]; then cat "$FAKE_GH_PRS" 2>/dev/null || echo "[]"; exit 0; fi
echo "unsupported: $*" >&2; exit 1
`);
await chmod(path.join(fakeBin, "gh"), 0o755);
const env = (state, extra = {}) => ({ ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, FIELD_REPORT_STATE_ROOT: state, FAKE_GH_PRS: path.join(path.dirname(state), "prs.json"), ...extra });

async function fr(args, cwd, state, extra) {
  return (await exec(process.execPath, [cli, ...args], { cwd, env: env(state, extra) })).stdout;
}
// A failing fr call's combined output, for asserting on BLOCKED and errors.
async function frFails(args, cwd, state, extra) {
  try { await fr(args, cwd, state, extra); } catch (error) { return `${error.stdout}${error.stderr}`; }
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

const briefIds = (output) => Object.fromEntries([...output.matchAll(/^([\w-]+): brief (\w+)/gm)].map((match) => [match[1], match[2]]));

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
  assert.match(prompt, /Try to falsify the change\./);
  assert.doesNotMatch(prompt, /documents it names|merge-ready/, "reviewers aren't pointed at the repository's own review docs");
  assert.doesNotMatch(prompt, /spec \(PR description\)|There is no spec|The developer wrote/, "CRR gets neither the spec nor the messages");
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

// Captures a developer message the way the prompt-submit hook does.
function say(ctx, message, host = "claude") {
  const result = spawnSync(process.execPath, [cli, "hook", "prompt-submit", host], { cwd: ctx.repo, env: env(ctx.state), input: JSON.stringify({ cwd: ctx.repo, prompt: message }), encoding: "utf8" });
  assert.equal(result.status, 0);
}

test("MRR briefs the three seats: design gets the spec, intent the spec and the developer's words, correctness neither", async () => {
  const ctx = await fixture();
  await feature(ctx);
  say(ctx, "Make the README say feature.");
  say(ctx, "Yes, ship it.", "devin");
  await writeFile(path.join(ctx.root, "prs.json"), JSON.stringify([{ number: 7, body: "## Problem\nThe README is stale.\n\n## Proposed solution\nSay feature." }]));
  const output = await fr(["mrr"], ctx.repo, ctx.state);
  const ids = briefIds(output);
  assert.deepEqual(Object.keys(ids), ["correctness", "design", "intent"], "first-use runs only when asked for");
  assert.match(output, /^Spec: the description of pull request #7\.$/m);
  assert.equal((output.match(/^  launch: /gm) || []).length, 3);
  assert.match(output, new RegExp(`launch: export FIELD_REPORT_REVIEW=1 && cd '[^']+' && claude --print .*--allowedTools "Read,Grep,Glob,Bash\\(git diff [^"]*\\)" .* < '[^']+${ids.intent}\\.md' > '[^']+${ids.intent}\\.out'`));
  assert.match(output, /other correctness models, if this one cannot start: gpt-5\.6-sol/);
  const read = (role) => readFile(path.join(ctx.state, "briefs", `${ids[role]}.md`), "utf8");
  const [correctness, design, intent] = await Promise.all(["correctness", "design", "intent"].map(read));
  for (const prompt of [correctness, design, intent]) {
    assert.match(prompt, /```diff\ndiff --git a\/README\.md b\/README\.md\n[\s\S]*-test\n\+feature\n```/, "MRR carries base..head");
    assert.doesNotMatch(prompt, /Commit messages|Body explains why|Author's notes/, "no agent-written inputs");
  }
  const spec = /The spec \(PR description\), from pull request #7:\n```markdown\n## Problem\nThe README is stale\./;
  assert.match(design, spec);
  assert.match(design, /1\. Is any of this overengineering[\s\S]*A piece the spec asks for is needed/);
  assert.doesNotMatch(design, /The developer wrote/);
  assert.match(intent, spec);
  assert.match(intent, /Sent from branch feature, oldest first:\n\n### [^\n]*sent from branch feature\nThe host \(claude\) gave no transcript, so the agent's message this answers isn't shown\.\nThe developer wrote:\n```text\nMake the README say feature\.\n```/);
  assert.match(intent, /The host \(devin\) gave no transcript[^\n]*\nThe developer wrote:\n```text\nYes, ship it\.\n```/);
  assert.doesNotMatch(correctness, /spec \(PR description\)|The developer wrote/);
  assert.match(await frFails(["mrr", "--model", "x"], ctx.repo, ctx.state), /name only that seat with --seats <seat>/);
  assert.match(await frFails(["mrr", "--seats", "design", "--model", "not-listed"], ctx.repo, ctx.state), /not a design model/);
  assert.match(await frFails(["mrr", "--seats", "review"], ctx.repo, ctx.state), /Seats are correctness, design, intent, first-use/);
});

test("intent gets this branch's messages first, then other branches' by recency, and says when some were left out", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const other = path.join(ctx.root, "other-wt");
  await git(["worktree", "add", "-q", "-b", "other", other], ctx.repo);
  const sayIn = (cwd, message) => spawnSync(process.execPath, [cli, "hook", "prompt-submit", "claude"], { cwd, env: env(ctx.state), input: JSON.stringify({ cwd, prompt: message }), encoding: "utf8" });
  sayIn(ctx.repo, `Old paste: ${"p".repeat(155 * 1024)}`);
  sayIn(ctx.repo, "Feature, first.");
  sayIn(other, `Other, older. ${"o".repeat(5 * 1024)}`);
  sayIn(ctx.repo, "Feature, second.");
  sayIn(other, `Other, newer, long: ${"q".repeat(44 * 1024)}`);
  const id = briefIds(await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state)).intent;
  const prompt = await readFile(path.join(ctx.state, "briefs", `${id}.md`), "utf8");
  const at = (text) => prompt.indexOf(text);
  assert.ok(at("Sent from branch feature, oldest first:") < at("Old paste") && at("Old paste") < at("Feature, first.") && at("Feature, first.") < at("Feature, second."), "this branch's messages first, oldest first");
  assert.ok(at("Feature, second.") < at("Sent from other branches, most recent first") && at("Sent from other branches") < at("Other, newer"));
  assert.equal(at("Other, older."), -1, "the window fills with this branch's messages, then the most recent of the others");
  assert.match(prompt, /1 message was left out to fit this brief\./);
});

test("without a pull request, or when gh fails, the briefs say there is no spec", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const none = await fr(["mrr", "--seats", "intent,design"], ctx.repo, ctx.state);
  const ids = briefIds(none);
  const intent = await readFile(path.join(ctx.state, "briefs", `${ids.intent}.md`), "utf8");
  assert.match(intent, /There is no spec for this branch: no open pull request was found for it\. Work from the developer's messages/);
  assert.match(intent, /No messages from the developer were captured for this repository/);
  assert.match(await readFile(path.join(ctx.state, "briefs", `${ids.design}.md`), "utf8"), /There is no spec for this branch: no open pull request was found for it\. Ask the questions of the diff alone/);
  const failed = await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state, { FAKE_GH_FAIL: "1" });
  assert.match(failed, /^Warning: could not read the pull request for feature, so the briefs have no spec: gh: not signed in$/m);
  assert.match(await readFile(path.join(ctx.state, "briefs", `${ids.intent}.md`), "utf8"), /There is no spec for this branch: its pull request could not be read\./);
  assert.doesNotMatch(await fr(["mrr", "--seats", "correctness"], ctx.repo, ctx.state, { FAKE_GH_FAIL: "1" }), /Warning/, "correctness doesn't read the spec");
});

test("first-use runs only when asked for, in a sandbox clone, and its NO_GO blocks until fixed or accepted", async () => {
  const ctx = await fixture();
  const head = await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  for (const role of ["correctness", "design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY on this HEAD/, "the panel is three seats");
  const output = await fr(["mrr", "--seats", "first-use"], ctx.repo, ctx.state);
  const id = briefIds(output)["first-use"];
  const sandbox = output.match(/^  sandbox: (.+)$/m)[1];
  assert.equal((await git(["rev-parse", "HEAD"], path.join(sandbox, "repo"))).stdout.trim(), head, "a fresh clone of HEAD");
  assert.equal((await git(["remote"], path.join(sandbox, "repo"))).stdout.trim(), "", "the clone has no origin to push to");
  assert.match(output, new RegExp(`launch: export FIELD_REPORT_REVIEW=1 && cd '${sandbox}' && claude --print --permission-mode acceptEdits`));
  assert.match(output, /run first-use only with its printed command/);
  // Briefing again reuses the open brief and leaves its sandbox alone.
  await writeFile(path.join(sandbox, "work-in-progress.txt"), "reviewer was here\n");
  const again = await fr(["mrr", "--seats", "first-use"], ctx.repo, ctx.state);
  assert.equal(again.match(/^  sandbox: (.+)$/m)[1], sandbox);
  assert.equal(await readFile(path.join(sandbox, "work-in-progress.txt"), "utf8"), "reviewer was here\n");
  const prompt = await readFile(path.join(ctx.state, "briefs", `${id}.md`), "utf8");
  assert.match(prompt, /Use the repository's own build/);
  assert.doesNotMatch(prompt, /```diff|spec/, "first-use gets only the repository");
  await recordMrr(ctx, id, envelope("NO_GO", { findings: ["Install step fails"] }));
  await assert.rejects(access(sandbox), "the sandbox goes once the review is recorded");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /BLOCKED\n- first-use NO_GO on this head.*F1: Install step fails/);
  await commit(ctx.repo, "fix.txt", "fix\n", "Fix install");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /first-use NO_GO at \w+; rerun this seat after the fix: F1: Install step fails/);
  await fr(["accept", "--finding", "F1", "--reason", "Docs only", "--actor", "dev"], ctx.repo, ctx.state);
  const carried = await frFails(["gate", "open"], ctx.repo, ctx.state);
  assert.match(carried, /CARRIED: correctness reviewed \w+, 1 line changed since; design reviewed \w+, 1 line changed since; intent reviewed \w+, 1 line changed since\./, "first-use never needs a rerun");
  assert.match(carried, /first-use F1 accepted by dev: Docs only/);
});

test("recording settles a seat once per head; a user's acceptance or a newer head clears a NO_GO", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  const ambiguous = path.join(ctx.root, "plain.json");
  await writeFile(ambiguous, JSON.stringify(envelope()));
  assert.match(await frFails(["mrr", "--record", ambiguous], ctx.repo, ctx.state), /Several MRR briefs are open.*pass --brief/);
  assert.match(await fr(["mrr", "--record", ambiguous, "--brief", ids.correctness], ctx.repo, ctx.state), /Recorded correctness GO/);
  await recordMrr(ctx, ids.design, { ...envelope(), briefId: ids.design });
  assert.match(await recordMrr(ctx, ids.intent, envelope("NO_GO", { findings: ["Unlikely edge"], questions: ["Keep history on removal?"] })), /Finding IDs: F1\./);
  assert.match(await frFails(["mrr", "--seats", "intent"], ctx.repo, ctx.state), /intent already reviewed this head \(NO_GO\)/);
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
  const rerun = briefIds(await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state)).intent;
  assert.match(await readFile(path.join(ctx.state, "briefs", `${rerun}.md`), "utf8"), /that the developer accepted\. They are accepted; don't re-raise them:\n- F1: Unlikely edge/);
  const carried = await frFails(["gate", "open"], ctx.repo, ctx.state);
  assert.match(carried, /open gate at \w+: CARRIED: correctness reviewed \w+, 1 line changed since;.*Rerun those seats, or record the developer's decision to skip with fr skip --actor <name>/);
  assert.match(await fr(["status"], ctx.repo, ctx.state), /^MRR: CARRIED: correctness/m);
  assert.match(await frFails(["skip"], ctx.repo, ctx.state), /Specify --actor/);
  assert.match(await fr(["skip", "--actor", "dev"], ctx.repo, ctx.state), /Recorded dev's skip of the rerun for \w+ \(correctness reviewed \w+, 1 line changed since; design/);
  const skip = (await readFile(path.join(ctx.state, "branches", "sample", "feature.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.type === "skip");
  assert.deepEqual([skip.actor, skip.carried.map((seat) => [seat.role, seat.linesChanged])], ["dev", [["correctness", 1], ["design", 1], ["intent", 1]]]);
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY \(rerun skipped by dev for this HEAD; correctness reviewed \w+, 1 line changed since/);
  await writeFile(path.join(ctx.repo, "scratch.txt"), "x\n");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /- carried, rerun skipped by dev for this HEAD: correctness/, "a block after a skip doesn't ask for the skipped rerun");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(ctx.repo, "scratch.txt"));
  assert.match(await frFails(["skip", "--actor", "dev"], ctx.repo, ctx.state), /The gate is READY at \w+; a skip applies only when it is CARRIED/);
  await commit(ctx.repo, "later.txt", "a\nb\n", "Later");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /CARRIED: correctness reviewed \w+, 3 lines changed since/, "the skip was for that HEAD only");
  await writeFile(path.join(ctx.repo, "dirty.txt"), "x\n");
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /BLOCKED\n- checkout has uncommitted changes/);
});

test("a seat rerun after a fix verifies that seat's own open findings", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  await recordMrr(ctx, ids.correctness, envelope("NO_GO", { findings: ["Real bug"] }));
  for (const role of ["design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  await commit(ctx.repo, "fix.txt", "fix\n", "Fix the bug");
  const blocked = await frFails(["gate", "open"], ctx.repo, ctx.state);
  assert.match(blocked, /correctness NO_GO at \w+; rerun this seat after the fix: F1: Real bug/);
  assert.match(blocked, /- carried, to rerun once unblocked: design reviewed \w+, 1 line changed since; intent reviewed \w+, 1 line changed since/, "a block still names the carried seats");
  const rerun = briefIds(await fr(["mrr", "--seats", "correctness"], ctx.repo, ctx.state));
  const prompt = await readFile(path.join(ctx.state, "briefs", `${rerun.correctness}.md`), "utf8");
  assert.match(prompt, /open findings from an earlier head\. Account for every one by its ID[\s\S]*- F1: Real bug/);
  assert.match(prompt, /resolved and stillPresent as arrays of the earlier findings' IDs/);
  assert.match(await frFails(["mrr", "--record", await writeOut(ctx, envelope()), "--brief", rerun.correctness], ctx.repo, ctx.state), /missing F1/, "a GO can't silently drop F1");
  assert.match(await recordMrr(ctx, rerun.correctness, envelope("NO_GO", { stillPresent: ["F1"] })), /Still present: F1\./);
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /correctness NO_GO on this head.*F1: Real bug/);
});

test("an older open brief for a seat is void once the seat is briefed again", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const early = briefIds(await fr(["mrr", "--seats", "correctness"], ctx.repo, ctx.state)).correctness;
  await commit(ctx.repo, "more.txt", "more\n", "More");
  const late = briefIds(await fr(["mrr", "--seats", "correctness"], ctx.repo, ctx.state)).correctness;
  assert.match(await frFails(["mrr", "--record", await writeOut(ctx, envelope("NO_GO", { findings: ["Real bug"] })), "--brief", early], ctx.repo, ctx.state), new RegExp(`Brief ${early} is void: correctness was briefed again as ${late}`));
  assert.match(await fr(["mrr", "--record", await writeOut(ctx, envelope())], ctx.repo, ctx.state), /Recorded correctness GO/, "without --brief, only the live brief is open");
  // Another model for the same seat voids the first model's brief too.
  await commit(ctx.repo, "again.txt", "again\n", "Again");
  const first = briefIds(await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state)).intent;
  const fallback = briefIds(await fr(["mrr", "--seats", "intent", "--model", "claude-fable-5-1"], ctx.repo, ctx.state)).intent;
  assert.notEqual(first, fallback);
  assert.notEqual(briefIds(await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state)).intent, first, "a void brief isn't reused");
  const sandboxOf = (output) => output.match(/^  sandbox: (.+)$/m)[1];
  const oldSandbox = sandboxOf(await fr(["mrr", "--seats", "first-use"], ctx.repo, ctx.state));
  await fr(["mrr", "--seats", "first-use", "--model", "gpt-6-astra-sandbox"], ctx.repo, ctx.state);
  await assert.rejects(access(oldSandbox), "a void first-use brief's clone goes");
});

async function writeOut(ctx, value) {
  const file = path.join(ctx.root, `out-${Math.random()}.json`);
  await writeFile(file, JSON.stringify(value));
  return file;
}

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
  assert.match(await frFails(["mrr", "--seats=intent"], ctx.repo, ctx.state), /Write --seats <value>, not --seats=intent/);
  for (const flag of ["--notes", "--brr", "--seat"]) assert.match(await frFails(["mrr", flag, "x"], ctx.repo, ctx.state), new RegExp(`Unknown flag ${flag} for fr mrr`));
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
  const first = briefIds(await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state)).intent;
  const again = await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state);
  assert.match(again, new RegExp(`^intent: brief ${first} \\(already open; prompt refreshed\\)`, "m"));
  assert.match(again, /launch: /);
  say(ctx, "Added later");
  await fr(["mrr", "--seats", "intent"], ctx.repo, ctx.state);
  assert.match(await readFile(path.join(ctx.state, "briefs", `${first}.md`), "utf8"), /Added later/, "a reused brief's prompt picks up new messages");
  assert.notEqual(briefIds(await fr(["mrr", "--seats", "intent", "--model", "claude-fable-5-1"], ctx.repo, ctx.state)).intent, first, "another model is another brief");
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
  const id = briefIds(await fr(["mrr", "--seats", "design"], ctx.repo, ctx.state)).design;
  const prompt = path.join(ctx.state, "briefs", `${id}.md`);
  await writeFile(prompt, "stale\n");
  await fr(["mrr", "--seats", "design"], ctx.repo, ctx.state);
  assert.match(await readFile(prompt, "utf8"), /```diff\ndiff --git a\/README\.md/, "reusing the brief rewrites its diff");

  await commit(ctx.repo, "big.txt", `${"x".repeat(99)}\n`.repeat(9000), "Add a large file");
  const output = await fr(["mrr", "--seats", "design"], ctx.repo, ctx.state);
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

test("gate open notes a missing CRR without blocking, old decisions are ignored, and a missing origin is explained", async () => {
  const ctx = await fixture();
  await feature(ctx);
  assert.match(await frFails(["decide", "Keep it small"], ctx.repo, ctx.state), /Unknown command: decide/);
  // A decision an older fr recorded stays in the log, unread.
  await mkdir(path.join(ctx.state, "branches", "sample"), { recursive: true });
  await appendFile(path.join(ctx.state, "branches", "sample", "feature.jsonl"), `${JSON.stringify({ type: "decision", text: "Keep it small", head: "x" })}\n`);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  for (const role of ["correctness", "design", "intent"]) assert.doesNotMatch(await readFile(path.join(ctx.state, "briefs", `${ids[role]}.md`), "utf8"), /Keep it small/);
  assert.doesNotMatch(await fr(["status"], ctx.repo, ctx.state), /Keep it small|Decisions/);
  for (const role of ["correctness", "design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  const open = await fr(["gate", "open"], ctx.repo, ctx.state);
  assert.match(open, /READY on this HEAD/);
  assert.match(open, /- no CRR recorded on this branch \(this does not block\)/);
  await git(["remote", "remove", "origin"], ctx.repo);
  assert.match(await frFails(["mrr"], ctx.repo, ctx.state), /fr: MRR needs origin\/main to compare against: add an origin remote and run git fetch$/m);
});

test("fr trr writes a cold brief, the rubric and the diff only, with a launch command per seat's default model, and records nothing", async () => {
  const ctx = await fixture();
  await feature(ctx);
  say(ctx, "Make the README say feature.");
  await writeFile(path.join(ctx.root, "prs.json"), JSON.stringify([{ number: 7, body: "The spec" }]));
  const output = await fr(["trr"], ctx.repo, ctx.state);
  assert.match(output, /^TRR of feature at \w+ against origin\/main \(\w+\), not recorded$/m);
  assert.deepEqual([...output.matchAll(/^([\w.-]+):$/gm)].map((match) => match[1]), ["gpt-6-astra", "grok-4.6", "claude-opus-5-5"]);
  assert.equal((output.match(/^  launch: export FIELD_REPORT_REVIEW=1 && cd /gm) || []).length, 3);
  const prompt = await readFile(output.match(/^  prompt: (.+)$/m)[1], "utf8");
  assert.match(prompt, /^Independently assess the exact diff below as if you had never seen the branch/);
  assert.match(prompt, /4\. For that simpler shape: stay on this branch, or rebuild\?/);
  assert.match(prompt, /```diff\ndiff --git a\/README\.md b\/README\.md\n[\s\S]*\+feature\n```\n$/);
  assert.doesNotMatch(prompt, /The spec|Make the README|Body explains why|briefId/, "no spec, messages, commits or record contract");
  assert.doesNotMatch(await readFile(path.join(ctx.state, "branches", "sample", "feature.jsonl"), "utf8").catch(() => ""), /trr/);
});

test("an open first-use NO_GO survives a rebase until a later first-use GO or an acceptance", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const firstUse = briefIds(await fr(["mrr", "--seats", "first-use"], ctx.repo, ctx.state))["first-use"];
  await recordMrr(ctx, firstUse, envelope("NO_GO", { findings: ["Install fails"] }));
  // Rewrite the reviewed commit without fixing it, then review the panel at the new HEAD.
  await git(["commit", "-q", "--amend", "-m", "Add the feature, reworded"], ctx.repo);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  for (const role of ["correctness", "design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /BLOCKED\n- first-use has open findings from an earlier review; rerun this seat to account for them[^\n]*F1: Install fails/);
  const rerun = briefIds(await fr(["mrr", "--seats", "first-use"], ctx.repo, ctx.state))["first-use"];
  assert.match(await readFile(path.join(ctx.state, "briefs", `${rerun}.md`), "utf8"), /- F1: Install fails/, "the rerun must account for F1");
  assert.match(await recordMrr(ctx, rerun, envelope("GO", { resolved: ["F1"] })), /Resolved: F1\./);
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY on this HEAD/);
});

test("a required seat's open finding survives a rebase: the rerun must account for it", async () => {
  const ctx = await fixture();
  await feature(ctx);
  const ids = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  await recordMrr(ctx, ids.correctness, envelope("NO_GO", { findings: ["Real bug"] }));
  for (const role of ["design", "intent"]) await recordMrr(ctx, ids[role], envelope());
  await git(["commit", "-q", "--amend", "-m", "Add the feature, reworded"], ctx.repo);
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /missing correctness review; its open findings carry over: F1: Real bug/);
  const rerun = briefIds(await fr(["mrr"], ctx.repo, ctx.state));
  assert.match(await readFile(path.join(ctx.state, "briefs", `${rerun.correctness}.md`), "utf8"), /- F1: Real bug/, "the rerun brief delivers F1");
  assert.match(await frFails(["mrr", "--record", await writeOut(ctx, envelope()), "--brief", rerun.correctness], ctx.repo, ctx.state), /missing F1/, "a GO can't drop it");
  await recordMrr(ctx, rerun.correctness, envelope("NO_GO", { stillPresent: ["F1"] }));
  for (const role of ["design", "intent"]) await recordMrr(ctx, rerun[role], envelope());
  assert.match(await frFails(["gate", "open"], ctx.repo, ctx.state), /correctness NO_GO on this head.*F1: Real bug/);
  await fr(["accept", "--finding", "F1", "--reason", "Known", "--actor", "dev"], ctx.repo, ctx.state);
  assert.match(await fr(["gate", "open"], ctx.repo, ctx.state), /READY on this HEAD/);
});
