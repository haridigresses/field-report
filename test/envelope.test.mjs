import "./support/seats.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { parseEnvelope, normalizeReview } from "../src/envelope.mjs";

const review = { reviewComplete: true, delegationId: "11111111-1111-1111-1111-111111111111", verdict: "GO" };

test("parseEnvelope accepts a plain JSON object", () => {
  assert.deepEqual(parseEnvelope(JSON.stringify(review)), review);
});

test("parseEnvelope accepts one fenced JSON object", () => {
  assert.deepEqual(parseEnvelope(`Here is the review:\n\`\`\`json\n${JSON.stringify(review, null, 2)}\n\`\`\`\n`), review);
});

test("parseEnvelope accepts a Claude CLI result string", () => {
  const wrapper = { is_error: false, subtype: "success", result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), review);
});

test("parseEnvelope accepts a Claude CLI result object", () => {
  const wrapper = { is_error: false, subtype: "success", result: review };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), review);
});

test("parseEnvelope does not unwrap a failed Claude CLI wrapper", () => {
  const wrapper = { is_error: true, subtype: "error", result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope does not unwrap a wrapper missing the success contract", () => {
  const wrapper = { result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope does not unwrap a successful wrapper with an empty result", () => {
  const wrapper = { is_error: false, subtype: "success", result: "  " };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope accepts a Cursor CLI stream-json result line", () => {
  const stream = [
    JSON.stringify({ type: "system", subtype: "init" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(review) })
  ].join("\n");
  assert.deepEqual(parseEnvelope(stream), review);
});

test("parseEnvelope does not unwrap a failed Cursor result wrapper", () => {
  const wrapper = { type: "result", subtype: "error", is_error: true, result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope does not unwrap a Cursor result missing is_error", () => {
  const wrapper = { type: "result", subtype: "success", result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope does not unwrap a Cursor result missing subtype", () => {
  const wrapper = { type: "result", is_error: false, result: JSON.stringify(review) };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), wrapper);
});

test("parseEnvelope extracts a JSON object after wrapper preamble", () => {
  const wrapper = { is_error: false, subtype: "success", result: `Sure.\n${JSON.stringify(review)}` };
  assert.deepEqual(parseEnvelope(JSON.stringify(wrapper)), review);
});

const brief = { id: "a1b2c3d4", kind: "crr", role: "crr", head: "a".repeat(40), baseHead: "b".repeat(40), tree: "c".repeat(40), model: "composer-2" };

test("parseEnvelope unwraps an agy json result", () => {
  assert.deepEqual(parseEnvelope(JSON.stringify({ status: "SUCCESS", response: "```json\n{\"verdict\":\"GO\"}\n```" })), { verdict: "GO" });
  assert.deepEqual(parseEnvelope(JSON.stringify({ status: "ERROR", response: "{\"verdict\":\"GO\"}" })), { status: "ERROR", response: "{\"verdict\":\"GO\"}" });
});

test("normalizeReview keeps substantive evidence and flattens single-field text objects", () => {
  const input = { reviewComplete: true, independent: true, verdict: "NO_GO",
    findings: [{ text: "Real defect" }], unresolved: ["Could not inspect diff"],
    summary: "Limited evidence", questions: [{ text: "Keep old reviews?" }] };
  const normalized = normalizeReview(input, brief);
  assert.deepEqual(normalized.findings, ["Real defect"]);
  assert.deepEqual(normalized.unresolved, input.unresolved);
  assert.equal(normalized.verdict, "NO_GO");
  assert.deepEqual(normalized.questions, ["Keep old reviews?"]);
});

test("normalizeReview rejects echoed identity that conflicts with the brief", () => {
  for (const key of ["briefId", "kind", "role", "head", "baseHead", "tree"]) {
    assert.throws(() => normalizeReview({ [key]: "wrong", findings: [] }, brief), new RegExp(key));
  }
  assert.equal(normalizeReview({ briefId: brief.id, head: brief.head, findings: [] }, brief).briefId, brief.id);
});

test("normalization cannot erase malformed findings or promote pass into GO", () => {
  for (const key of ["findings", "unresolved"]) {
    for (const value of [[{ detail: "Cannot inspect diff" }], [{ text: "Looks fine", limitation: "Cannot inspect diff" }], [null], [42], [" "]]) {
      assert.throws(() => normalizeReview({ findings: [], unresolved: [], [key]: value }, brief));
    }
  }
  const normalized = normalizeReview({ verdict: "pass", summary: "Cannot inspect diff" }, brief);
  assert.equal(normalized.verdict, "pass");
  assert.equal(normalized.findings, undefined);
});
