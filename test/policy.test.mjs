import "./seats-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { assertSeatOpen, botsReasons, evaluateMrr, findingLedger, NO_GITHUB_CHECKS_REASON, openReasons, gateVerdict, REVIEW_ROLES, validateReview } from "../src/policy.mjs";

const head = "a".repeat(40), baseHead = "b".repeat(40), tree = "c".repeat(40), older = "d".repeat(40);
const target = { head, baseHead };
let counter = 0;
const brief = (role, extras = {}) => ({ id: `b${(counter += 1)}`, kind: role === "crr" ? "crr" : "mrr", role, model: role === "crr" ? null : "some-model", head, baseHead, ...(role === "crr" ? { tree } : {}), ...extras });

function envelope(extras = {}) {
  return {
    verdict: extras.verdict || "GO", findings: extras.findings || [], unresolved: extras.unresolved || [], questions: extras.questions || [],
    summary: "Complete adversarial review",
    scores: { mergeReadiness: 90, structuralRisk: 10, implementationQuality: 88, evidenceConfidence: 92, outcomeConfidence: 91 },
    simplerPath: "None found.",
    ...(extras.model ? { model: extras.model } : {})
  };
}

const review = (role, extras = {}) => validateReview(envelope(extras), brief(role, extras.brief));
const panel = (extras = {}) => REVIEW_ROLES.map((role) => review(role, extras[role] || {}));
const accept = (findingId) => ({ type: "accept", findingId, reason: "Unlikely and fails safe", actor: "user" });

test("a review keeps only known fields, takes identity from its brief, and needs a model", () => {
  const recorded = validateReview({ ...envelope(), provider: "openai", delegationId: "x", scoreRationale: {}, necessity: "necessary" }, brief("design"));
  assert.equal(recorded.model, "some-model");
  assert.equal(recorded.head, head);
  for (const key of ["provider", "delegationId", "scoreRationale", "necessity"]) assert.equal(key in recorded, false);
  for (const key of ["findings", "unresolved", "questions"]) assert.throws(() => validateReview({ ...envelope(), [key]: undefined }, brief("design")), new RegExp(`${key} must be a string array`));
  assert.throws(() => validateReview({ ...envelope(), simplerPath: " " }, brief("design")), /simplerPath/);
  assert.equal(validateReview(envelope(), brief("crr")).model, null, "CRR may go unnamed");
  assert.throws(() => validateReview(envelope(), brief("design", { model: null })), /requires a model id/);
  assert.equal(validateReview(envelope({ model: "any-local-model" }), brief("crr")).model, "any-local-model");
  assert.equal(validateReview(envelope({ model: "m" }), brief("crr")).simplerPath, "None found.", "every seat keeps simplerPath");
});

test("a verdict must match its findings; questions are kept", () => {
  assert.throws(() => review("correctness", { verdict: "NO_GO" }), /NO_GO requires at least one finding/);
  assert.throws(() => review("correctness", { findings: ["Bug"] }), /GO cannot carry findings/);
  assert.deepEqual(review("correctness", { questions: ["Keep old reviews?"] }).questions, ["Keep old reviews?"]);
  assert.throws(() => review("correctness", { questions: [""] }), /questions must be a nonblank string array/);
  assert.throws(() => validateReview({ ...envelope(), verdict: "pass" }, brief("design")), /GO or NO_GO/);
});

test("MRR is READY only with a deciding review from every seat; CRR findings never enter the ledger", () => {
  const crr = review("crr", { verdict: "NO_GO", findings: ["Owner-facing gap"], model: "m" });
  const missing = evaluateMrr({ target, entries: [crr, review("correctness")] });
  assert.equal(missing.ready, false);
  assert.match(missing.reasons.join(" "), /missing design review.*missing intent review/);
  assert.deepEqual(findingLedger([crr]), []);
  const ready = evaluateMrr({ target, entries: [crr, ...panel()] });
  assert.equal(ready.ready, true);
  assert.deepEqual(gateVerdict(ready, []), { word: "READY", carried: [] });
  assert.equal(gateVerdict(ready, ["checkout has uncommitted changes"]).word, "BLOCKED");
});

test("a seat's review of an earlier head carries forward, bounded by the ancestors map", () => {
  const entries = panel({ design: { brief: { head: older } } });
  const ancestors = new Map([[head, 0], [older, 2]]);
  const carried = evaluateMrr({ target, entries, ancestors });
  assert.equal(carried.ready, true);
  assert.equal(gateVerdict(carried, []).word, "CARRIED");
  assert.deepEqual(gateVerdict(carried, []).carried.map((seat) => seat.role), ["design"]);
  assert.equal(gateVerdict(carried, [], { actor: "dev" }).word, "READY", "a recorded skip turns CARRIED into READY");
  // A head outside base..HEAD (a reused branch name) does not count.
  assert.match(evaluateMrr({ target, entries, ancestors: new Map([[head, 0]]) }).reasons.join(" "), /missing design review/);
});

test("the reviewed commit nearest HEAD is a seat's evidence, but a finding no later review resolved still blocks", () => {
  const ancestors = new Map([[head, 0], [older, 1]]);
  const entries = [review("design"), review("design", { brief: { head: older }, verdict: "NO_GO", findings: ["Old defect"] }), review("correctness"), review("intent")];
  const gate = evaluateMrr({ target, entries, ancestors });
  assert.equal(gate.seats.design.review.verdict, "GO", "HEAD's review is the evidence");
  assert.match(gate.reasons.join(" "), /design has open findings from an earlier review; rerun this seat to account for them.*F1: Old defect/, "a GO that never saw F1 doesn't clear it");
});

test("a NO_GO blocks until the seat reviews a newer head or the user accepts the finding", () => {
  const entries = panel({ intent: { verdict: "NO_GO", findings: ["Edge case"] } });
  const blocked = evaluateMrr({ target, entries });
  assert.match(blocked.reasons.join(" "), /intent NO_GO on this head.*F1: Edge case/);
  assert.throws(() => assertSeatOpen(entries, "intent", head), /already reviewed this head \(NO_GO\).*fr accept/);
  assert.doesNotThrow(() => assertSeatOpen(entries, "intent", older));
  const accepted = evaluateMrr({ target, entries: [...entries, accept("F1")] });
  assert.equal(accepted.ready, true);
  assert.match(accepted.notes.join(" "), /intent F1 accepted by user: Unlikely and fails safe/);
});

test("finding IDs number MRR findings and unresolved items across the branch", () => {
  const ledger = findingLedger([review("correctness", { verdict: "NO_GO", findings: ["A"], unresolved: ["B"] }), review("design", { verdict: "NO_GO", findings: ["C"] })]);
  assert.deepEqual(ledger.map((item) => `${item.id}:${item.category}:${item.text}`), ["F1:finding:A", "F2:unresolved:B", "F3:finding:C"]);
});

test("READY lists reviewers' open questions for the user", () => {
  const gate = evaluateMrr({ target, entries: panel({ design: { questions: ["Should removal delete history?"] } }) });
  assert.equal(gate.ready, true);
  assert.match(gate.notes.join(" "), /design asks the user: Should removal delete history\?/);
});

test("bots gate rejects branch, base, and unsuccessful checks without draft ceremony", () => {
  const reasons = botsReasons({
    project: { baseBranch: "main" }, checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: true, headRefOid: head, headRefName: "feature", baseRefName: "develop", statusCheckRollup: [{ conclusion: "CANCELLED", status: "COMPLETED" }] },
    target: { head, branch: "other" }
  });
  assert.match(reasons.join(" "), /configured base/);
  assert.match(reasons.join(" "), /unsuccessful conclusion/);
  assert.match(reasons.join(" "), /reviewed branch/);
  assert.doesNotMatch(reasons.join(" "), /already non-draft/);
});

test("an already-ready PR with matching evidence is fine", () => {
  const reasons = botsReasons({
    project: { baseBranch: "main" }, checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: "feature", baseRefName: "main", statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }], reviewThreads: [] },
    target: { head, branch: "feature" }
  });
  assert.deepEqual(reasons, []);
});

test("open and bots gates block when checkout HEAD does not match the reviewed head", () => {
  const moved = "e".repeat(40);
  assert.match(openReasons({ checkout: { dirty: false, head: moved }, target: { head } }).join(" "), /does not match reviewed head/);
  const reasons = botsReasons({
    project: { baseBranch: "main" }, checkout: { dirty: false, head: moved },
    pr: { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: "feature", baseRefName: "main", statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }], reviewThreads: [] },
    target: { head, branch: "feature" }
  });
  assert.match(reasons.join(" "), /does not match reviewed head/);
});

test("bots gate blocks an empty GitHub check rollup", () => {
  const empty = botsReasons({
    project: { baseBranch: "main" }, checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: "feature", baseRefName: "main", statusCheckRollup: [], reviewThreads: [] },
    target: { head, branch: "feature" }
  });
  assert.deepEqual(empty, [NO_GITHUB_CHECKS_REASON]);
  const missing = botsReasons({
    project: { baseBranch: "main" }, checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: "feature", baseRefName: "main", reviewThreads: [] },
    target: { head, branch: "feature" }
  });
  assert.deepEqual(missing, [NO_GITHUB_CHECKS_REASON]);
});

test("bots gate blocks unresolved review threads from bots and humans", () => {
  const pr = { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: "feature", baseRefName: "main", statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }] };
  const base = { project: { baseBranch: "main" }, checkout: { dirty: false, head }, target: { head, branch: "feature" } };
  const reasons = botsReasons({ ...base, pr: { ...pr, reviewThreads: [
    { resolved: false, path: "src/doctor.mjs", line: 43, author: "chatgpt-codex-connector", body: "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow)</sub></sub>  Check the wrapper**\n\nDetails" },
    { resolved: true, path: "README.md", line: 5, author: "hari", body: "done" }
  ] } });
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /^1 unresolved review thread; fix each or reply why not; resolve bot threads, and leave a person's thread for them to resolve: src\/doctor.mjs:43 \(chatgpt-codex-connector\) Check the wrapper$/);
  assert.deepEqual(botsReasons({ ...base, pr: { ...pr, reviewThreads: [{ resolved: true, path: "a", line: 1, author: "x", body: "y" }] } }), []);
  assert.deepEqual(botsReasons({ ...base, pr }), ["review threads were not checked"]);
});

test("a review accounts for every prior finding by ID; a still-present one keeps its ID and blocks", () => {
  const first = review("design", { brief: { head: older }, verdict: "NO_GO", findings: ["Overbuilt cache", "Extra flag"] });
  const entries = [first, review("correctness"), review("intent")];
  const prior = [{ id: "F1", text: "Overbuilt cache" }, { id: "F2", text: "Extra flag" }];
  const rerun = (input) => validateReview({ ...envelope(input), ...input }, brief("design", { prior }));
  assert.throws(() => rerun({ resolved: ["F1"] }), /account for every prior finding.*missing F2/);
  assert.throws(() => rerun({ resolved: ["F1", "F2", "F3"] }), /accounts for F3, which its brief didn't deliver/);
  assert.throws(() => rerun({ resolved: ["F1", "F2"], stillPresent: ["F2"] }), /both resolved and still present/);
  assert.throws(() => rerun({ resolved: ["F1"], stillPresent: ["F2"] }), /GO cannot carry .*still-present/);
  assert.throws(() => validateReview({ ...envelope(), resolved: ["F1"] }, brief("design")), /accounts for F1, which its brief didn't deliver/);
  const resolved = rerun({ resolved: ["F1", "F2"] });
  assert.deepEqual([resolved.resolved, resolved.stillPresent], [["F1", "F2"], []]);
  const ancestors = new Map([[head, 0], [older, 1]]);
  assert.equal(evaluateMrr({ target, entries: [...entries, resolved], ancestors }).ready, true);
  const still = rerun({ verdict: "NO_GO", resolved: ["F2"], stillPresent: ["F1"] });
  const blocked = evaluateMrr({ target, entries: [...entries, still], ancestors });
  assert.match(blocked.reasons.join(" "), /design NO_GO on this head.*F1: Overbuilt cache/);
  assert.doesNotMatch(blocked.reasons.join(" "), /F2/);
  assert.equal(evaluateMrr({ target, entries: [...entries, still, accept("F1")], ancestors }).ready, true, "accepting the carried ID clears it");
});
