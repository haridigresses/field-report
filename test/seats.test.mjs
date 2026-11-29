import "./support/seats.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { EXAMPLE_SEATS } from "./support/seats.mjs";
import { CRR_ROLE, evaluateMrrGate, seatingFor, validateReview } from "../src/policy.mjs";
import { crrModels, parseSeatConfig, seatConfig, useSeatConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");
const example = JSON.parse(await readFile(EXAMPLE_SEATS, "utf8"));
const clone = () => structuredClone(example);
const neon = { models: [{ id: "gemini-4-neon", launch: "agy", cliModel: "gemini-4-neon-high" }] };
const withNeon = () => ({ ...clone(), seats: { ...clone().seats, design: neon } });

test("the example config seats the three-lab default panel", () => {
  const config = parseSeatConfig(example);
  assert.deepEqual(Object.fromEntries(Object.entries(config.seats).map(([role, seat]) => [role, seat.models.map((model) => model.id)])), {
    correctness: ["gpt-6-astra", "gpt-5.6-sol"],
    design: ["grok-4.6"],
    intent: ["claude-opus-5-5", "claude-fable-5-1", "claude-fable-5"]
  });
});

test("config file accepts codex, claude, cursor, agy, devin, and native launchers, supports optional crr seat, and rejects malformed seats", () => {
  const multi = parseSeatConfig({
    schemaVersion: 1,
    seats: {
      correctness: { models: [{ id: "gpt-x", launch: "codex" }, { id: "devin-x", launch: "devin" }] },
      design: { models: [{ id: "gemini-4-neon", launch: "agy", cliModel: "gemini-4-neon-high" }, { id: "grok-4.6", launch: "cursor", cliModel: "cursor-grok-4.6-high" }] },
      intent: { models: [{ id: "claude-opus-5-5", launch: "claude" }, { id: "local-host", launch: "native" }] },
      crr: { models: [{ id: "composer-2", launch: "cursor" }] }
    }
  });
  assert.equal(multi.seats.design.models[0].launch, "agy");
  assert.equal(multi.seats.correctness.models[1].launch, "devin");
  assert.equal(multi.seats.intent.models[1].launch, "native");
  assert.equal(multi.seats.crr.models[0].id, "composer-2");

  const broken = (edit) => { const raw = clone(); edit(raw); return () => parseSeatConfig(raw); };
  assert.throws(broken((raw) => { raw.schemaVersion = 2; }), /schemaVersion must be 1/);
  assert.throws(broken((raw) => { delete raw.seats.intent; }), /missing seat intent/);
  assert.throws(broken((raw) => { raw.seats["cheap-review"] = neon; }), /unknown seat cheap-review/);
  assert.throws(broken((raw) => { raw.seats["fable-challenge"] = raw.seats.intent; delete raw.seats.intent; }), /seats were renamed/);
  assert.throws(broken((raw) => { raw.seats.design = { models: [] }; }), /needs a non-empty models list/);
  assert.throws(broken((raw) => { raw.seats.design.models.push({ id: "grok-4.6", launch: "cursor", cliModel: "cursor-grok-4.6-high" }); }), /lists a model twice/);
  assert.throws(broken((raw) => { raw.seats.design = { models: [{ id: "gpt-6-astra", launch: "cursor" }] }; }), /gpt-6-astra launches differently in two seats/);
  assert.throws(broken((raw) => { raw.seats.design = { models: [{ id: "gemini-4-neon-high", launch: "cursor" }] }; }), /bare model id without a cursor- prefix or effort suffix/);
  assert.throws(broken((raw) => { raw.seats.design.models[0].launch = "ssh"; }), /launch must be one of codex, claude, cursor, agy, devin, native/);
  assert.throws(broken((raw) => { raw.seats.design.models[0].cliModel = "grok; rm -rf ~"; }), /cliModel must be one token/);
});

test("plans in the config file fail with a pointer to per-project plan homes", () => {
  assert.throws(() => parseSeatConfig({ ...clone(), plans: { home: "ref" } }), /plans moved to each project/);
});

test("crrModels defaults to configured MRR seat models when seats.crr is omitted, or uses seats.crr when set", () => {
  try {
    useSeatConfig(clone());
    assert.equal(crrModels()[0].id, "gpt-6-astra");
    assert.equal(seatingFor(CRR_ROLE, "grok-4.6-high").model, "grok-4.6");
    assert.throws(() => seatingFor(CRR_ROLE, "unlisted-model"), /not a valid crr model/);

    useSeatConfig({ ...clone(), seats: { ...clone().seats, crr: { models: [{ id: "composer-2", launch: "cursor" }] } } });
    assert.deepEqual(crrModels().map((m) => m.id), ["composer-2"]);
    assert.equal(seatingFor(CRR_ROLE).model, "composer-2");
    assert.throws(() => seatingFor(CRR_ROLE, "grok-4.6"), /not a valid crr model/);
  } finally {
    useSeatConfig(null);
  }
});

test("editing the config later does not reinterpret recorded reviews", () => {
  const head = "a".repeat(40), baseHead = "b".repeat(40), branch = "feat/x";
  const makeBrief = (role) => ({ id: randomUUID(), kind: "mrr", role, branch, head, baseHead, model: seatingFor(role).model, seatModels: seatingFor(role).seatModels, route: "cli" });
  const makeReview = (brief) => validateReview({
    reviewComplete: true, independent: true, verdict: "GO", kind: "mrr", role: brief.role, runId: brief.id, branch, head, baseHead, model: brief.model, route: "cli",
    findings: [], unresolved: [], summary: "Clean.",
    ...(brief.role === "intent" ? { intentSummary: "Goal: ship x." } : {}),
    scores: { mergeReadiness: 90, structuralRisk: 10, implementationQuality: 85, evidenceConfidence: 90, outcomeConfidence: 85 },
    scoreRationale: { mergeReadiness: "r", structuralRisk: "r", implementationQuality: "r", evidenceConfidence: "r", outcomeConfidence: "r" },
    necessity: "necessary", simplerPath: "None.", scopeDrift: "none", contractIntegrity: "sound", evidenceQuality: "strong"
  }, brief);

  const briefs = ["correctness", "design", "intent"].map(makeBrief);
  const pendingDesign = makeBrief("design");
  const reviews = briefs.map(makeReview);
  assert.equal(evaluateMrrGate({ target: { branch, head, baseHead }, reviews }).ready, true);
  try {
    useSeatConfig(withNeon());
    assert.equal(evaluateMrrGate({ target: { branch, head, baseHead }, reviews }).ready, true);
    assert.equal(makeReview(pendingDesign).model, "grok-4.6");
  } finally {
    useSeatConfig(null);
  }
});

test("a missing config file explains how to create one, and fr seats prints resolved panel", async () => {
  const previous = process.env.FIELD_REPORT_CONFIG;
  try {
    process.env.FIELD_REPORT_CONFIG = path.join(os.tmpdir(), "fr-no-such-config.json");
    useSeatConfig(null);
    assert.throws(() => seatConfig(), /No Field Report config at .*fr-no-such-config\.json/);
  } finally {
    process.env.FIELD_REPORT_CONFIG = previous;
    useSeatConfig(null);
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "fr-seats-cli-"));
  const cfgPath = path.join(root, "config.json");
  await writeFile(cfgPath, JSON.stringify(clone()));
  const out = (await exec(process.execPath, [cli, "seats"], {
    env: { ...process.env, ZDOTDIR: root, FIELD_REPORT_STATE_ROOT: path.join(root, "state"), FIELD_REPORT_CONFIG: cfgPath }
  })).stdout;
  assert.match(out, new RegExp(`Config: ${cfgPath}`));
  assert.match(out, /design:\n  default: grok-4\.6 via cursor \(cursor-grok-4\.6-high\)/);
});
