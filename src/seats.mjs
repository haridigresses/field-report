import { readFileSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Field Report knows no model names. The user's config lists each model with
// the shell command that launches it, and which models may fill each MRR seat
// (the first is the default). Adding a model or a CLI is a config edit.

export const REVIEW_ROLES = ["correctness", "design", "intent"];
// What each seat checks; shown on the settings page.
export const SEAT_PURPOSES = {
  correctness: "Bugs, security, data integrity, error paths, and whether the tests cover them.",
  design: "How it is built: whether each piece is needed, whether it is the simplest mechanism, and whether it respects boundaries.",
  intent: "What it does: whether it matches the commits, notes and your decisions, and nothing more."
};
// Launch templates may use these. Paths arrive shell-quoted; {diff} is the
// exact read-only inspection command for the brief's target.
export const PLACEHOLDERS = {
  prompt: "the brief's prompt file",
  output: "where the reviewer's output should go (fr ... --record reads it)",
  repo: "the checkout under review",
  model: "the model id",
  diff: "the exact git diff command for the target (base..head, or HEAD..staged tree for CRR)"
};
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

// FIELD_REPORT_CONFIG, else $XDG_CONFIG_HOME/field-report/config.json, else
// ~/.config/field-report/config.json.
export function configPath() {
  if (process.env.FIELD_REPORT_CONFIG) return process.env.FIELD_REPORT_CONFIG;
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "field-report", "config.json");
}

export const EXAMPLE_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "config.example.json");

let active = null;

function fail(message) { throw new Error(`Config: ${message}`); }

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function onlyKeys(value, allowed, label) {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) fail(`${label} has unknown key ${JSON.stringify(extra)}; allowed keys are ${allowed.join(", ")}`);
}

export function parseConfig(raw) {
  object(raw, "the config");
  // A version jump is a hard cut: say so instead of migrating.
  if (raw.schemaVersion === 1) fail(`this is the old config format (schemaVersion 1, with launch kinds), and there is no migration. Move it aside and start from ${EXAMPLE_CONFIG}`);
  if (raw.schemaVersion !== 2) fail("schemaVersion must be 2");
  onlyKeys(raw, ["schemaVersion", "models", "seats"], "the config");
  const models = {};
  for (const [id, entry] of Object.entries(object(raw.models, "models"))) {
    if (!MODEL_ID.test(id)) fail(`model id ${JSON.stringify(id)} must be one token of letters, numbers, dots, colons, underscores and hyphens`);
    onlyKeys(object(entry, `models.${id}`), ["launch"], `models.${id}`);
    if (typeof entry.launch !== "string" || !entry.launch.trim()) fail(`models.${id}.launch must be the command that launches this reviewer`);
    const unknown = [...entry.launch.matchAll(/\{([a-z]+)\}/g)].map((match) => match[1]).find((name) => !PLACEHOLDERS[name]);
    if (unknown) fail(`models.${id}.launch uses {${unknown}}; placeholders are ${Object.keys(PLACEHOLDERS).map((name) => `{${name}}`).join(" ")}`);
    models[id] = { id, launch: entry.launch.trim() };
  }
  if (!Object.keys(models).length) fail("models is empty; list at least one model and its launch command");
  const rawSeats = object(raw.seats, "seats");
  const unknownSeat = Object.keys(rawSeats).find((role) => !REVIEW_ROLES.includes(role));
  if (unknownSeat) fail(`seats has unknown seat ${unknownSeat}; seats are ${REVIEW_ROLES.join(", ")}`);
  const seats = {};
  for (const role of REVIEW_ROLES) {
    const list = rawSeats[role];
    if (!Array.isArray(list) || !list.length) fail(`seats.${role} must list at least one model id`);
    const missing = list.find((id) => !models[id]);
    if (missing != null) fail(`seats.${role} lists ${JSON.stringify(missing)}, which is not in models`);
    if (new Set(list).size !== list.length) fail(`seats.${role} lists a model twice`);
    seats[role] = [...list];
  }
  return { models, seats };
}

// Tests can inject a parsed config; the CLI reads the file once per process.
export function useConfig(raw) { active = raw == null ? null : { source: "injected", config: parseConfig(raw) }; return active?.config; }

export function loadConfig() {
  if (active) return active.config;
  const file = configPath();
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error(`No Field Report config at ${file}. Copy ${EXAMPLE_CONFIG} there (node scripts/install.mjs does this), then edit it.`);
    throw error;
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) { fail(`${file} is not valid JSON: ${error.message}`); }
  active = { source: file, config: parseConfig(raw) };
  return active.config;
}

export function configSource() { loadConfig(); return active.source; }

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\"'\"'")}'`;

// The model's launch command with its placeholders filled in.
export function launchCommand(modelId, values) {
  const entry = loadConfig().models[modelId];
  if (!entry) return null;
  return entry.launch.replace(/\{([a-z]+)\}/g, (_, name) => (["prompt", "output", "repo"].includes(name) ? shellQuote(values[name]) : name === "model" ? modelId : values[name]));
}

// For the settings page: the file as written (or the shipped example when
// there is none yet), plus any parse error, without throwing.
export async function readRawConfig(file = configPath()) {
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { path: file, exists: false, raw: JSON.parse(await readFile(EXAMPLE_CONFIG, "utf8")), error: null };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return { path: file, exists: true, raw: null, error: `${file} is not valid JSON: ${error.message}` }; }
  try { parseConfig(raw); return { path: file, exists: true, raw, error: null }; }
  catch (error) { return { path: file, exists: true, raw, error: error.message }; }
}

// Validate with the same parser the CLI uses, then replace the file atomically.
export async function saveConfig(raw, file = configPath()) {
  const config = parseConfig(raw);
  await mkdir(path.dirname(file), { recursive: true });
  // Write through a symlink (a dotfiles repo, say) instead of replacing it.
  let target = file;
  try { target = await realpath(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = `${target}.${process.pid}.next`;
  await writeFile(temporary, `${JSON.stringify(raw, null, 2)}\n`);
  await rename(temporary, target);
  active = { source: file, config };
  return config;
}
