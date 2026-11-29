import "./support/seats.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  assertCrrTreeOpen,
  assertSeatOpen,
  botsReasons,
  CRR_ROLE,
  evaluateCrrGate,
  evaluateMrrGate,
  findingLedger,
  identityKey,
  NO_GITHUB_CHECKS_REASON,
  openReasons,
  readyLabel,
  REVIEW_ROLES,
  seatingFor,
  validateReview
} from "../src/policy.mjs";
import { normalizeId, seatFor } from "../src/seats.mjs";

const head = "a".repeat(40);
const baseHead = "b".repeat(40);
const tree = "c".repeat(40);
const older = "d".repeat(40);
const branch = "feat/rebuild";
const mrrTarget = { branch, head, baseHead };
const crrTarget = { branch, head, baseHead, tree };

function makeBrief(role, extras = {}) {
  if (role === CRR_ROLE) {
    const seated = seatingFor(CRR_ROLE, extras.model || null);
    return {
      id: extras.id || randomUUID(),
      kind: "crr",
      role: CRR_ROLE,
      branch,
      head: extras.head || head,
      baseHead: extras.baseHead || baseHead,
      tree: extras.tree || tree,
      model: seated.model,
      seatModels: seated.seatModels,
      route: extras.route || "cli"
    };
  }
  const seated = seatingFor(role, extras.model || null);
  return {
    id: extras.id || randomUUID(),
    kind: "mrr",
    role,
    branch,
    head: extras.head || head,
    baseHead: extras.baseHead || baseHead,
    model: extras.model || seated.model,
    seatModels: extras.seatModels || seatFor(role).models.map((m) => m.id),
    route: extras.route || "cli"
  };
}

function makeReview(role, extras = {}) {
  const brief = extras.brief || makeBrief(role, extras);
  const isCrr = role === CRR_ROLE;
  return validateReview({
    reviewComplete: true,
    independent: true,
    runId: brief.id,
    ...(extras.reviewerId ? { reviewerId: extras.reviewerId } : {}),
    kind: brief.kind,
    role: brief.role,
    branch: brief.branch,
    head: brief.head,
    baseHead: brief.baseHead,
    ...(isCrr ? { tree: brief.tree } : {}),
    provider: extras.provider || "openai",
    model: extras.model || brief.model,
    route: brief.route,
    verdict: extras.verdict || "GO",
    findings: extras.findings || [],
    unresolved: extras.unresolved || [],
    ...(extras.questions ? { questions: extras.questions } : {}),
    summary: extras.summary || "Thorough adversarial review",
    scores: { mergeReadiness: 90, structuralRisk: 10, implementationQuality: 88, evidenceConfidence: 92, outcomeConfidence: 91 },
    scoreRationale: { mergeReadiness: "r", structuralRisk: "r", implementationQuality: "r", evidenceConfidence: "r", outcomeConfidence: "r" },
    ...(!isCrr ? {
      necessity: "necessary",
      simplerPath: "None found.",
      scopeDrift: "none",
      contractIntegrity: "sound",
      evidenceQuality: "strong"
    } : {})
  }, brief);
}

test("model ids normalize Cursor prefixes and effort suffixes, and provider field is ignored", () => {
  assert.equal(normalizeId("cursor-grok-4.6-high"), "grok-4.6");
  assert.equal(normalizeId("cursor-grok-4.6-high-fast"), "grok-4.6");
  assert.equal(normalizeId("claude-fable-5-1-thinking-high"), "claude-fable-5-1");
  assert.equal(normalizeId("grok 4.6"), null);

  const rec = makeReview("correctness", { provider: "OpenAI" });
  assert.equal("provider" in rec, false);
});

test("identityKey namespaces coordinator and owner labels", () => {
  assert.deepEqual(identityKey("aon", "coordinator"), { key: "aon/coordinator", fallback: "aon/coordinator-2" });
  assert.deepEqual(identityKey("ad", "owner"), { key: "ad/owner", fallback: "ad/owner-2" });
  assert.throws(() => identityKey("aon", "reviewer"), /coordinator or owner/);
});

test("R5: CRR enforces one verdict per staged tree, evaluates fr gate crr, and never blocks MRR", () => {
  const emptyGate = evaluateCrrGate({ target: crrTarget, reviews: [] });
  assert.equal(emptyGate.ready, false);
  assert.match(emptyGate.reasons[0], /missing crr review/);

  const noGoCrr = makeReview(CRR_ROLE, { verdict: "NO_GO", findings: ["Missing null check"] });
  assert.throws(() => assertCrrTreeOpen([noGoCrr], crrTarget), /crr already reviewed staged tree .* \(NO_GO\)/);
  assert.doesNotThrow(() => assertCrrTreeOpen([noGoCrr], { ...crrTarget, baseHead: "f".repeat(40) }), "same tree staged atop a new HEAD is open for CRR");
  assert.equal(evaluateCrrGate({ target: crrTarget, reviews: [noGoCrr] }).ready, false);

  // CRR findings never enter MRR ledger or block evaluateMrrGate
  const mrrReviews = [noGoCrr, ...REVIEW_ROLES.map((role) => makeReview(role))];
  assert.deepEqual(findingLedger(mrrReviews), []);
  assert.equal(evaluateMrrGate({ target: mrrTarget, reviews: mrrReviews }).ready, true);

  const goCrr = makeReview(CRR_ROLE, { tree: "e".repeat(40) });
  assert.equal(evaluateCrrGate({ target: { ...crrTarget, tree: "e".repeat(40) }, reviews: [noGoCrr, goCrr] }).ready, true);
});

test("MRR carries earlier GOs within baseHead..head, reruns only failing seats, and prevents same-head shopping", () => {
  const before = [
    makeReview("correctness", { head: older }),
    makeReview("design", { head: older, verdict: "NO_GO", findings: ["Unsound boundary"] }),
    makeReview("intent", { head: older })
  ];
  const ancestors = new Map([[head, 0], [older, 1]]);
  const blocked = evaluateMrrGate({ target: mrrTarget, reviews: before, ancestors });
  assert.equal(blocked.ready, false);
  assert.match(blocked.reasons.join(" "), /design NO_GO at dddddddddddd.*F1: Unsound boundary/);

  // Same-head shopping blocked
  const onHeadNoGo = [makeReview("design", { verdict: "NO_GO", findings: ["Still broken"] })];
  assert.throws(() => assertSeatOpen(onHeadNoGo, { role: "design", target: mrrTarget }), /already reviewed head aaaaaaaaaaaa \(NO_GO\)/);

  // Fix on new head reruns only design; correctness and intent carry forward
  const afterFix = [...before, makeReview("design", { head })];
  const ready = evaluateMrrGate({ target: mrrTarget, reviews: afterFix, ancestors });
  assert.equal(ready.ready, true);
  assert.equal(readyLabel(ready), "READY (carried; not reviewed on this HEAD by: correctness, intent)");
});

test("R7: unsettled product questions never block READY and are surfaced prominently; human acceptance clears findings", () => {
  const reviews = [
    makeReview("correctness", { questions: ["Should cache TTL be 5m or 15m?"] }),
    makeReview("design", { verdict: "NO_GO", findings: ["Unlikely edge case"] }),
    makeReview("intent")
  ];
  const accepted = evaluateMrrGate({
    target: mrrTarget,
    reviews,
    dispositions: [{ findingId: "F1", actor: "hari", reason: "Fails safe" }]
  });
  assert.equal(accepted.ready, true);
  assert.equal("intentSummary" in accepted, false, "L4: intentSummary dropped");
  assert.deepEqual(accepted.questions, [{ role: "correctness", question: "Should cache TTL be 5m or 15m?" }]);
  assert.ok(accepted.notes.some((n) => n.includes("correctness asks the user: Should cache TTL be 5m or 15m?")));
  assert.ok(accepted.notes.some((n) => n.includes("design F1 accepted by hari: Fails safe")));

  // C1: 3 distinct reviewer IDs required across MRR seats
  const colliding = [
    makeReview("correctness", { reviewerId: "subagent-same" }),
    makeReview("design", { reviewerId: "subagent-same" }),
    makeReview("intent", { reviewerId: "subagent-intent" })
  ];
  const collidingGate = evaluateMrrGate({ target: mrrTarget, reviews: colliding });
  assert.equal(collidingGate.ready, false);
  assert.match(collidingGate.reasons.join(" "), /Review seats require distinct reviewer IDs/);
});

test("R1 & R10: botsReasons has no draft ceremony, blocks empty check rollups, and separates bot vs human threads calmly", () => {
  const draftCheck = botsReasons({
    project: { baseBranch: "main" },
    checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: true, headRefOid: head, headRefName: branch, baseRefName: "main", statusCheckRollup: [{ conclusion: "SUCCESS" }], reviewThreads: [] },
    target: mrrTarget
  });
  assert.deepEqual(draftCheck, [], "isDraft alone does not add draft ceremony");

  const emptyRollup = botsReasons({
    project: { baseBranch: "main" },
    checkout: { dirty: false, head },
    pr: { number: 7, state: "OPEN", isDraft: false, headRefOid: head, headRefName: branch, baseRefName: "main", statusCheckRollup: [], reviewThreads: [] },
    target: mrrTarget
  });
  assert.deepEqual(emptyRollup, [NO_GITHUB_CHECKS_REASON]);

  assert.match(openReasons({ checkout: { dirty: true, head }, target: mrrTarget }).join(" "), /uncommitted changes/);

  const threadReasons = botsReasons({
    project: { baseBranch: "main" },
    checkout: { dirty: false, head },
    pr: {
      number: 7,
      state: "OPEN",
      isDraft: false,
      headRefOid: head,
      headRefName: branch,
      baseRefName: "main",
      statusCheckRollup: [{ conclusion: "SUCCESS" }],
      reviewThreads: [
        { resolved: false, path: "src/a.mjs", line: 10, author: "codex-bot[bot]", openerType: "Bot", botOnly: true, hasHumanComment: false, viewerRepliedLast: false, body: "Check null" },
        { resolved: false, path: "src/c.mjs", line: 30, author: "coderabbitai[bot]", openerType: "Bot", botOnly: false, hasHumanComment: true, viewerRepliedLast: false, body: "Bot note with human follow-up" },
        { resolved: false, path: "src/b.mjs", line: 20, author: "alice", openerType: "User", botOnly: false, hasHumanComment: true, viewerRepliedLast: true, body: "Why this shape?" }
      ]
    },
    target: mrrTarget
  });
  assert.equal(threadReasons.length, 3);
  assert.match(threadReasons[0], /1 unresolved bot thread \(fix in code and resolve silently/);
  assert.match(threadReasons[1], /1 unresolved human thread \(fix or reply once concisely, then leave for the reviewer to resolve\): src\/c\.mjs:30/);
  assert.match(threadReasons[2], /1 human thread awaiting human resolution \(already replied — do NOT comment again\)/);
});
