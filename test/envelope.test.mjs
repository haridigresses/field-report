import "./seats-config.mjs";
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

test("parseEnvelope finds the JSON object in a plain-text reply and rejects text without one", () => {
  assert.deepEqual(parseEnvelope(`I inspected the diff.\n\n${JSON.stringify(review)}\n\nDone.`), review);
  assert.throws(() => parseEnvelope("Looks good to me."), /must contain a JSON object/);
  assert.throws(() => parseEnvelope("[1, 2]"), /must contain a JSON object/);
});

const brief = { id: "a1b2c3d4", kind: "crr", role: "crr", head: "a".repeat(40), baseHead: "b".repeat(40), tree: "c".repeat(40), model: "composer-2" };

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

test("parseEnvelope finds the verdict object past braces in prose and earlier code fences", () => {
  const go = { verdict: "GO", summary: "Uses {braces} and \"quotes\" inside strings", findings: [] };
  assert.deepEqual(parseEnvelope(`The config uses {prompt} and {output}; see {"not": "it"}.\n\n${JSON.stringify(go)}\n\nThanks {done}.`), go);
  const fencedTwice = `Here is the change I looked at:\n\`\`\`js\nconst x = { a: 1 };\n\`\`\`\nAnd an example envelope:\n\`\`\`json\n{"verdict":"NO_GO","findings":["old"]}\n\`\`\`\nMy review:\n\`\`\`json\n${JSON.stringify(go, null, 2)}\n\`\`\`\n`;
  assert.deepEqual(parseEnvelope(fencedTwice), go, "the last fenced envelope wins");
  assert.deepEqual(parseEnvelope(`Before {"verdict":"NO_GO","findings":["draft"]} and then {"verdict":"GO","findings":[]} last.`), { verdict: "GO", findings: [] });
  assert.throws(() => parseEnvelope("No JSON here, just {placeholders} and {\"x\": 1}."), /must contain a JSON object/);
});
