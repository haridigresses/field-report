import "./support/seats.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { EXAMPLE_SEATS } from "./support/seats.mjs";
import { parseSeatConfig, seatConfig, seatFor, useSeatConfig } from "../src/seats.mjs";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");
const example = JSON.parse(await readFile(EXAMPLE_SEATS, "utf8"));
const clone = () => structuredClone(example);
const neon = { models: [{ id: "gemini-4-neon", launch: "cursor", cliModel: "gemini-4-neon-high" }] };
const withNeon = () => ({ ...clone(), seats: { ...clone().seats, "design": neon } });

test("the example config seats the three-lab default panel", () => {
  const config = parseSeatConfig(example);
  assert.deepEqual(Object.fromEntries(Object.entries(config.seats).map(([role, seat]) => [role, seat.models.map((model) => model.id)])), {
    "correctness": ["gpt-6-astra", "gpt-5.6-sol"],
    "design": ["grok-4.6"],
    "intent": ["claude-opus-5-5", "claude-fable-5-1", "claude-fable-5"]
  });
});

test("config file rejects malformed seats", () => {
  const broken = (edit) => { const raw = clone(); edit(raw); return () => parseSeatConfig(raw); };
  assert.throws(broken((raw) => { raw.schemaVersion = 2; }), /schemaVersion must be 1/);
  assert.throws(broken((raw) => { delete raw.seats["intent"]; }), /missing seat intent/);
  assert.throws(broken((raw) => { raw.seats["cheap-review"] = neon; }), /unknown seat cheap-review/);
  assert.throws(broken((raw) => { raw.seats["fable-challenge"] = raw.seats.intent; delete raw.seats.intent; }), /seats were renamed \(.*fable-challenge → intent\); rename the keys in /);
  assert.throws(broken((raw) => { raw.seats["design"] = { models: [] }; }), /needs a non-empty models list/);
  assert.throws(broken((raw) => { raw.seats["design"].models.push({ id: "grok-4.6", launch: "cursor", cliModel: "cursor-grok-4.6-high" }); }), /lists a model twice/);
  assert.throws(broken((raw) => { raw.seats["design"] = { models: [{ id: "gpt-6-astra", launch: "cursor" }] }; }), /gpt-6-astra launches differently in two seats/);
  assert.throws(broken((raw) => { raw.seats["design"] = { models: [{ id: "gemini-4-neon-high", launch: "cursor" }] }; }), /bare model id without a cursor- prefix or effort suffix/);
  assert.throws(broken((raw) => { raw.seats["design"].models[0].launch = "ssh"; }), /launch must be one of codex, claude, cursor/);
  assert.throws(broken((raw) => { raw.seats["design"].accept = "listed"; }), /unknown key "accept"/);
  assert.throws(broken((raw) => { raw.seats["design"].models[0].cliModel = "grok; rm -rf ~"; }), /cliModel must be one token/);
  assert.throws(broken((raw) => { raw.providers = {}; }), /unknown key "providers"/);
  assert.throws(broken((raw) => { raw.seats["design"].models[0].id = " "; }), /models\[0\]\.id is missing/);
});

test("plans in the config file fail with a pointer to per-project plan homes", () => {
  assert.throws(() => parseSeatConfig({ ...clone(), plans: { home: "ref" } }), /plans moved to each project; .*fr project update <id> --plans/);
});

test("a missing config file explains how to create one", () => {
  const previous = process.env.FIELD_REPORT_CONFIG;
  try {
    process.env.FIELD_REPORT_CONFIG = path.join(os.tmpdir(), "fr-no-such-config.json");
    useSeatConfig(null);
    assert.throws(() => seatConfig(), /No Field Report config at .*fr-no-such-config\.json\. Copy config\/config\.example\.json/);
  } finally { process.env.FIELD_REPORT_CONFIG = previous; useSeatConfig(null); }
});

