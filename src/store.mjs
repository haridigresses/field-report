import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEFAULT_ROOT = path.join(os.homedir(), ".local", "state", "field-report");

function requiredString(value, label, max = 1200) {
  const text = String(value || "").trim();
  if (!text || text.length > max || /[\0]/.test(text)) throw new Error(`${label} must be between 1 and ${max} characters`);
  return text;
}

function optionalString(value, label, max = 1200) {
  if (value == null || String(value).trim() === "") return null;
  return requiredString(value, label, max);
}

function id(value, label = "ID") {
  const text = requiredString(value, label, 100).toLowerCase();
  if (!/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/.test(text)) throw new Error(`${label} uses lowercase letters, numbers, underscores, and hyphens`);
  return text;
}

// Reversible, collision-free filename stem for any git branch name.
export function branchKey(branch) {
  return encodeURIComponent(requiredString(branch, "Branch name", 300)).replaceAll(".", "%2E");
}

async function readJson(file, fallback = undefined) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT" && fallback !== undefined) return fallback; throw error; }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.next`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

const CONTROL = /[\u0000-\u001f\u007f]/;

// A project points at two outside places: where agents file todos and where
// multi-PR plans live. Each is a service plus an optional free-text reference.
// Field Report stores only the pointer. Changing the service drops the old
// reference unless the same update names one.
export const TODO_SERVICES = ["github", "linear", "notion", "ref"];
export const PLAN_SERVICES = ["repo", "linear", "notion", "ref"];

function normalizeDestination(value, previous, { services, fallback, what, flag }) {
  const prior = previous || { service: fallback, reference: null };
  if (value == null) return prior;
  const service = value.service == null ? prior.service : String(value.service).toLowerCase();
  if (!services.includes(service)) throw new Error(`${what} must be ${services.join(", ")}`);
  if (value.clearReference && value.reference != null) throw new Error(`Use --${flag}-reference or --clear-${flag}-reference, not both`);
  let reference = value.clearReference || service !== prior.service ? null : prior.reference ?? null;
  if (value.reference != null) reference = requiredString(value.reference, `${what} reference`, 200);
  if (reference != null && CONTROL.test(reference)) throw new Error(`${what} reference cannot contain control characters or line breaks`);
  if (service === "repo" && reference != null) throw new Error("A repo plan home takes no reference; plans go in docs/plans/");
  return { service, reference };
}

export function normalizeTodos(value, previous = null) { return normalizeDestination(value, previous, { services: TODO_SERVICES, fallback: "github", what: "Todos", flag: "todos" }); }
export function normalizePlans(value, previous = null) { return normalizeDestination(value, previous, { services: PLAN_SERVICES, fallback: "repo", what: "Plan home", flag: "plans" }); }

// One-token form for list output: github, linear:ENG/agent-todo, notion:Plans.
export const destinationTarget = (value) => `${value.service}${value.reference ? `:${value.reference}` : ""}`;

export function defaultStateRoot() { return process.env.FIELD_REPORT_STATE_ROOT || DEFAULT_ROOT; }

// State is keyed by (project, branch): one append-only log per branch holds
// its briefs, reviews, acceptances and skipped reruns. Each project also has
// one log of the developer's captured messages.
export function createStore(root = defaultStateRoot()) {
  root = path.resolve(root);
  const lock = path.join(root, ".write-lock");
  const projectFile = (projectId) => path.join(root, "projects", `${id(projectId, "Project ID")}.json`);
  const captureFile = (projectId) => path.join(root, "captures", `${id(projectId, "Project ID")}.jsonl`);
  const branchFile = (projectId, branch) => path.join(root, "branches", id(projectId, "Project ID"), `${branchKey(branch)}.jsonl`);

  async function init() {
    await Promise.all(["projects", "branches", "briefs", "captures"].map((entry) => mkdir(path.join(root, entry), { recursive: true })));
    return root;
  }

  async function locked(operation) {
    await init();
    const deadline = Date.now() + 10_000;
    while (true) {
      try { await mkdir(lock); break; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw new Error(`Another Field Report writer is active (lock ${lock}); if no fr is running, remove that folder`);
        await sleep(50);
      }
    }
    try { return await operation(); } finally { await rm(lock, { recursive: true, force: true }); }
  }

  async function projects() {
    let files;
    try { files = (await readdir(path.join(root, "projects"))).filter((file) => file.endsWith(".json")).sort(); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    return (await Promise.all(files.map((file) => readJson(path.join(root, "projects", file))))).map(withDestinations);
  }

  async function project(projectId) {
    const value = await readJson(projectFile(projectId), null);
    if (!value) throw new Error(`Unknown project: ${projectId}`);
    return withDestinations(value);
  }

  // Projects saved without todos or plans read as the defaults.
  function withDestinations(value) { return { ...value, todos: normalizeTodos(null, value.todos), plans: normalizePlans(null, value.plans) }; }

  // assertFree runs under the lock, so two adds of one repository cannot race.
  async function saveProject(value, { assertFree = null } = {}) {
    const record = {
      id: id(value.id, "Project ID"),
      label: requiredString(value.label || value.id, "Project label", 160),
      repoPath: path.resolve(requiredString(value.repoPath, "Repository path", 1000)),
      githubRepo: optionalString(value.githubRepo, "GitHub repository", 300),
      baseBranch: optionalString(value.baseBranch, "Base branch", 200) || "main",
      todos: normalizeTodos(value.todos),
      plans: normalizePlans(value.plans),
      updatedAt: new Date().toISOString()
    };
    await locked(async () => {
      if (await readJson(projectFile(record.id), null)) throw new Error(`Project already exists: ${record.id}`);
      if (assertFree) await assertFree(await projects());
      await writeJson(projectFile(record.id), record);
    });
    return record;
  }

  async function updateProject(projectId, value, { assertFree = null } = {}) {
    return locked(async () => {
      const previous = await project(projectId);
      if (assertFree) await assertFree((await projects()).filter((other) => other.id !== previous.id));
      const record = {
        ...previous,
        label: value.label == null ? previous.label : requiredString(value.label, "Project label", 160),
        repoPath: value.repoPath == null ? previous.repoPath : path.resolve(requiredString(value.repoPath, "Repository path", 1000)),
        githubRepo: value.githubRepo == null ? previous.githubRepo : optionalString(value.githubRepo, "GitHub repository", 300),
        baseBranch: value.baseBranch == null ? previous.baseBranch : requiredString(value.baseBranch, "Base branch", 200),
        todos: normalizeTodos(value.todos, previous.todos),
        plans: normalizePlans(value.plans, previous.plans),
        updatedAt: new Date().toISOString()
      };
      await writeJson(projectFile(projectId), record);
      return record;
    });
  }

  // Removing a project deletes its record and its recorded review state.
  async function removeProject(projectId) {
    const target = await project(projectId);
    return locked(async () => {
      await rm(path.join(root, "branches", target.id), { recursive: true, force: true });
      await rm(captureFile(target.id), { force: true });
      await rm(projectFile(target.id));
      return target;
    });
  }

  async function log(projectId, branch) {
    try { return (await readFile(branchFile(projectId, branch), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }

  // Appends one entry. check sees the branch log under the lock and may throw
  // or return extra fields for the entry.
  async function append(projectId, branch, value, check = null) {
    return locked(async () => {
      const entries = await log(projectId, branch);
      const extra = check ? await check(entries) : null;
      const entry = { ...value, ...(extra || {}), at: new Date().toISOString() };
      const file = branchFile(projectId, branch);
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      return entry;
    });
  }

  // A brief's prompt and the suggested output path live beside the state.
  async function writePrompt(briefId, text) {
    await init();
    const prompt = path.join(root, "briefs", `${briefId}.md`);
    await writeFile(prompt, text, { mode: 0o600 });
    return { prompt, output: path.join(root, "briefs", `${briefId}.out`) };
  }

  // The developer's captured messages for a project, oldest first. Appends
  // aren't locked, so a torn line is skipped rather than failing every read.
  async function captures(projectId) {
    const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
    try { return (await readFile(captureFile(projectId), "utf8")).split("\n").filter(Boolean).map(parse).filter(Boolean); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }

  // No lock: a prompt hook must not wait on one, and each capture is a single
  // appended line that nothing reads back and rewrites.
  async function capture(projectId, value) {
    const entry = { at: new Date().toISOString(), ...value };
    await mkdir(path.join(root, "captures"), { recursive: true });
    await appendFile(captureFile(projectId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  }

  return { root, init, projects, project, saveProject, updateProject, removeProject, log, append, writePrompt, captures, capture };
}
