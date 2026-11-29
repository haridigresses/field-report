import "./support/seats.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_DECISIONS_HEADER, buildReviewPrompt, executeRoleReview, isCliStartOrAuthFailure } from "../src/runner.mjs";

const target = {
  kind: "mrr",
  branch: "feat/x",
  head: "a".repeat(40),
  baseHead: "b".repeat(40),
  repoRoot: process.cwd()
};
const inventory = { files: ["src/a.mjs"], additions: 10, deletions: 2 };

test("R6 & R13: buildReviewPrompt labels fr decide entries as agent-recorded and scopes USER CONTRACT strictly to intent", () => {
  const userContract = { text: "### VERBATIM USER PROMPTS\nSecret prompt text" };
  const builderRationale = "Commit log: touched src/a.mjs for lock ordering";
  const decisions = [{ text: "The user's exact quote: drop --next" }];

  const correctnessPrompt = buildReviewPrompt({
    brief: { id: "11111111-1111-1111-1111-111111111111", kind: "mrr", role: "correctness", branch: "feat/x", head: target.head, baseHead: target.baseHead, model: "gpt-6-astra" },
    target,
    inventory,
    decisions,
    userContract,
    builderRationale
  });
  assert.doesNotMatch(correctnessPrompt, /Secret prompt text/);
  assert.doesNotMatch(correctnessPrompt, /USER CONTRACT/);
  assert.ok(correctnessPrompt.includes(AGENT_DECISIONS_HEADER));
  assert.match(correctnessPrompt, /- The user's exact quote: drop --next/);

  const intentPrompt = buildReviewPrompt({
    brief: { id: "22222222-2222-2222-2222-222222222222", kind: "mrr", role: "intent", branch: "feat/x", head: target.head, baseHead: target.baseHead, model: "claude-opus-5-5" },
    target,
    inventory,
    decisions,
    userContract,
    builderRationale
  });
  assert.match(intentPrompt, /## USER CONTRACT/);
  assert.doesNotMatch(intentPrompt, /intentSummary/, "L4: intentSummary dropped from schema and prompt");
  assert.match(intentPrompt, /Secret prompt text/);
  assert.match(intentPrompt, /## BUILDER TECHNICAL RATIONALE/);
  assert.ok(intentPrompt.includes(AGENT_DECISIONS_HEADER));
});

test("R9: executeRoleReview falls back ONLY on CLI start/auth failure — never on NO_GO, malformed/empty output, or timeout", async () => {
  const warnings = [];
  let calls = 0;
  const candidates = [
    { id: "gpt-6-astra", launch: "claude", cliModel: "gpt-6-astra" },
    { id: "gpt-5.6-sol", launch: "claude", cliModel: "gpt-5.6-sol" }
  ];
  const seatModels = candidates.map((c) => c.id);

  // 1. Start/auth failure -> falls back to next configured model
  const { review } = await executeRoleReview({
    kind: "mrr",
    role: "correctness",
    target,
    inventory,
    candidates,
    seatModels,
    onWarn: (msg) => warnings.push(msg),
    runShell: async (cmd) => {
      calls += 1;
      if (cmd.includes("gpt-6-astra")) {
        return { code: 1, stdout: "", stderr: "Error: not authenticated" };
      }
      return {
        code: 0,
        stderr: "",
        stdout: `${" ".repeat(105_000)}${JSON.stringify({
          reviewComplete: true,
          independent: true,
          verdict: "NO_GO",
          findings: ["Null dereference on line 12"],
          unresolved: [],
          summary: "Found bug.",
          scores: { mergeReadiness: 40, structuralRisk: 60, implementationQuality: 50, evidenceConfidence: 90, outcomeConfidence: 70 },
          scoreRationale: { mergeReadiness: "r", structuralRisk: "r", implementationQuality: "r", evidenceConfidence: "r", outcomeConfidence: "r" },
          necessity: "necessary",
          simplerPath: "None.",
          scopeDrift: "none",
          contractIntegrity: "mixed",
          evidenceQuality: "strong"
        })}`
      };
    }
  });
  assert.equal(calls, 2);
  assert.equal(warnings.length, 1);
  assert.equal(review.model, "gpt-5.6-sol");
  assert.equal(review.verdict, "NO_GO");
  assert.ok(review.rawSource.length > 105_000, "L6: full rawSource retained without 100KB truncation");

  // 2. Valid NO_GO on first model -> settles immediately without shopping
  let noGoCalls = 0;
  await executeRoleReview({
    kind: "mrr",
    role: "correctness",
    target,
    inventory,
    candidates,
    seatModels,
    runShell: async () => {
      noGoCalls += 1;
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          reviewComplete: true,
          independent: true,
          verdict: "NO_GO",
          findings: ["Real defect"],
          unresolved: [],
          summary: "Blocked.",
          scores: { mergeReadiness: 30, structuralRisk: 70, implementationQuality: 50, evidenceConfidence: 90, outcomeConfidence: 60 },
          scoreRationale: { mergeReadiness: "r", structuralRisk: "r", implementationQuality: "r", evidenceConfidence: "r", outcomeConfidence: "r" },
          necessity: "necessary",
          simplerPath: "None.",
          scopeDrift: "none",
          contractIntegrity: "broken",
          evidenceQuality: "strong"
        })
      };
    }
  });
  assert.equal(noGoCalls, 1);

  // 3. Malformed exit-0 output -> throws without falling back
  let malformedCalls = 0;
  await assert.rejects(
    executeRoleReview({
      kind: "mrr",
      role: "correctness",
      target,
      inventory,
      candidates,
      seatModels,
      runShell: async () => {
        malformedCalls += 1;
        return { code: 0, stderr: "", stdout: "{\"verdict\":\"NO_GO\",\"broken\":true}" };
      }
    }),
    /returned an invalid review envelope/
  );
  assert.equal(malformedCalls, 1);

  // 4. Empty exit-0 output -> throws without falling back
  let emptyCalls = 0;
  await assert.rejects(
    executeRoleReview({
      kind: "mrr",
      role: "correctness",
      target,
      inventory,
      candidates,
      seatModels,
      runShell: async () => {
        emptyCalls += 1;
        return { code: 0, stderr: "", stdout: "   " };
      }
    }),
    /empty output/
  );
  assert.equal(emptyCalls, 1);

  // 5. Timeout -> throws without falling back
  let timeoutCalls = 0;
  await assert.rejects(
    executeRoleReview({
      kind: "mrr",
      role: "correctness",
      target,
      inventory,
      candidates,
      seatModels,
      runShell: async () => {
        timeoutCalls += 1;
        return { code: 124, stdout: "", stderr: "", timedOut: true };
      }
    }),
    /timed out/
  );
  assert.equal(timeoutCalls, 1);

  // 6. Non-start mid-run crashes (including ones mentioning 'token', 'not found', 'disabled', or streamed turns) -> throw without falling back (L6)
  for (const midRunResult of [
    { code: 1, stdout: "", stderr: "Segmentation fault during tool call" },
    { code: 1, stdout: "", stderr: "Error: maximum output token limit exceeded" },
    { code: 1, stdout: "", stderr: "Error: file src/missing.mjs not found during Read tool" },
    { code: 1, stdout: "", stderr: "Error: experimental sandbox flag is disabled" },
    { code: 1, stdout: "{\"type\":\"assistant\",\"message\":\"inspecting\"}\n", stderr: "Error: not authenticated" }
  ]) {
    assert.equal(isCliStartOrAuthFailure(midRunResult), false);
    let crashCalls = 0;
    await assert.rejects(
      executeRoleReview({
        kind: "mrr",
        role: "correctness",
        target,
        inventory,
        candidates,
        seatModels,
        runShell: async () => {
          crashCalls += 1;
          return midRunResult;
        }
      }),
      /failed mid-run/
    );
    assert.equal(crashCalls, 1);
  }

  // Genuine spawn / missing-binary / pre-run auth or billing rejection -> true
  assert.equal(isCliStartOrAuthFailure({ code: 127, stdout: "", stderr: "zsh:1: command not found: codex" }), true);
  assert.equal(isCliStartOrAuthFailure({ code: 1, stdout: "{\"type\":\"thread.started\"}\n", stderr: "ERROR: Your workspace is out of credits." }), true);
});
