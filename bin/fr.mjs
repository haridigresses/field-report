#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { copyFile, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeReview, parseEnvelope } from "../src/envelope.mjs";
import { assertSeatOpen, botsReasons, evaluateMrr, findingLedger, openReasons, readyLabel, REVIEW_ROLES, seatStatus, validateReview } from "../src/policy.mjs";
import { ancestorHeads, branchAt, checkout, commitMessages, crrTarget, diffInventory, diffText, gitCommonDir, inspectCommand, mrrTarget, projectFor, pullRequest, stagedTree } from "../src/repository.mjs";
import { configPath, configSource, launchCommand, loadConfig } from "../src/seats.mjs";
import { createStore, defaultStateRoot, destinationTarget } from "../src/store.mjs";
import { doctor, formatDoctor } from "../src/doctor.mjs";
import { HOSTS, payloadDirs, sessionStartOutput } from "../src/hosts.mjs";
import { isHostNotice, replyTail, TRANSCRIPT_HOSTS } from "../src/capture.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = createStore();
const short = (sha) => String(sha || "").slice(0, 12);

function usage() {
  return `Field Report: review evidence for the current branch

fr crr [--model <id>]                         brief a review of the staged tree
fr crr --record <file> [--brief <id>] [--model <id>]
fr mrr [--seat <seat>] [--model <id>] [--notes <text>] [--brr <plan path>]
fr mrr --record <file> [--brief <id>] [--seat <seat>] [--model <id>]
fr status                                     CRR, MRR, decisions for this branch
fr gate open                                  READY or BLOCKED for MRR
fr gate bots                                  MRR plus the PR's checks and review threads
fr decide <decision text>
fr accept --finding <F-id> --reason <text> --actor <who>
fr project add <id> --repo <path> [--label <label>] [--github owner/repo] [--base main] [--todos github|linear|notion|ref] [--todos-reference <text>] [--plans repo|linear|notion|ref] [--plans-reference <text>]
fr project update <id> [same flags] [--clear-todos-reference] [--clear-plans-reference]
fr project list
fr project remove <id>
fr seats
fr doctor
fr ui [--port <n>]
fr hook session-start                         SessionStart hook: one line in a registered repo, else {}
fr hook prompt-submit <host>                  prompt-submit hook: keeps the developer's message in a registered repo

Seats: ${REVIEW_ROLES.join(", ")}. Field Report prints launch commands; it does not run reviewers, open pull requests, or merge.`;
}

// The flags each command takes: valued ones need a value, the rest take none.
const PROJECT_FLAGS = { valued: ["repo", "label", "github", "base", "todos", "todos-reference", "plans", "plans-reference"], bare: ["clear-todos-reference", "clear-plans-reference"] };
const FLAGS = {
  crr: { valued: ["model", "record", "brief"] },
  mrr: { valued: ["seat", "model", "notes", "brr", "record", "brief"] },
  accept: { valued: ["finding", "reason", "actor"] },
  "project add": PROJECT_FLAGS,
  "project update": PROJECT_FLAGS,
  ui: { valued: ["port"] }
};

function parse(command, values) {
  const positional = [];
  const spec = FLAGS[command] || FLAGS[`${command} ${values.find((value) => !value.startsWith("--"))}`] || {};
  const valued = spec.valued || [];
  const bare = spec.bare || [];
  const flags = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const name = value.slice(2);
    if (name.includes("=")) throw new Error(`Write ${value.split("=")[0]} <value>, not ${value}`);
    if (bare.includes(name)) { flags[name] = true; continue; }
    if (!valued.includes(name)) throw new Error(`Unknown flag --${name} for fr ${command}${[...valued, ...bare].length ? `; it takes ${[...valued, ...bare].map((flag) => `--${flag}`).join(", ")}` : ""}`);
    const next = values[index + 1];
    if (next == null || next.startsWith("--")) throw new Error(`Specify --${name} <value>`);
    flags[name] = next;
    index += 1;
  }
  return { positional, flags };
}

// A flag's string value, or an error when it is missing or bare.
function text(flags, name, message = `Specify --${name} <value>`) {
  const value = typeof flags[name] === "string" ? flags[name].trim() : "";
  if (!value) throw new Error(message);
  return value;
}
const optional = (flags, name) => (flags[name] == null ? null : text(flags, name));

// --todos/--plans pick a service; --<name>-reference says where in it.
function destinationFlags(flags, name) {
  const clear = flags[`clear-${name}-reference`];
  if (flags[name] == null && flags[`${name}-reference`] == null && !clear) return null;
  return { service: flags[name], reference: flags[`${name}-reference`], clearReference: Boolean(clear) };
}

async function context() {
  const project = await projectFor(await store.projects(), process.cwd());
  if (!project) throw new Error("No Field Report project matches this checkout; fr project add registers one");
  return { project, state: await checkout() };
}

const RUBRIC = {
  crr: "CRR: is this commit competent, and are there gaps the author should fix before keeping it? Stay short.",
  correctness: "Correctness seat: bugs, security, data integrity, error paths, regressions, and whether the tests cover them.",
  design: "Design seat: how the change is built. Is each piece needed, is it the simplest mechanism, does it respect existing boundaries, and would you pick this mechanism from scratch?",
  intent: "Intent seat: what the change does. Does it do what the commit messages, notes and user decisions ask, and only that? Look for assumed requirements nobody stated, scope beyond the request, and behavior a user would not expect."
};

// Briefs carry the diff itself, so reviewers never need git. Past this size
// the brief gives the git command instead.
const MAX_EMBEDDED_DIFF = 300 * 1024;

function fenced(text, language) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n?$/, "\n")}${fence}`;
}

function reviewPrompt(project, brief, { inventory, decisions, intent, diff }) {
  const target = brief.kind === "crr" ? `staged tree ${brief.tree} on top of ${brief.head}` : `head ${brief.head} against merge base ${brief.baseHead}`;
  const files = inventory.files.map((file) => `- ${file}`).join("\n") || "- none listed";
  const sections = [
    `Independently review ${project.id} branch ${brief.branch}: ${target}. You are the ${brief.role} reviewer${brief.model ? ` (${brief.model})` : ""} for brief ${brief.id}.`,
    RUBRIC[brief.role],
    diff == null
      ? `The diff is too large to include here. Inspect it with this read-only command:\n${inspectCommand(brief)}\nRead any file in the checkout for context.`
      : "The change under review is the exact diff at the end of this brief, after the return instructions. You don't need to run git; read any file in the checkout for context.",
    `Changed files (${inventory.files.length}; +${inventory.additions} −${inventory.deletions}):\n${files}`,
    "Judge the change against the repository's spec (its README and any spec documents it names) and the recorded decisions below. For each piece, ask whether it should exist before asking whether it is built correctly.",
    "Stay read-only. Do not run fr, use MCP servers, or ask for the author's conversation; the diff and the files in the checkout are your evidence. Do not defer to the author's framing, passing tests, or other reviewers."
  ];
  if (brief.kind === "mrr") sections.push("Findings are defects that should block this change: bugs, broken invariants, security or data problems, a piece that should not exist, or a change too broad to assess. Weigh likelihood and blast radius; an unlikely edge case that fails safely belongs in the summary. If accepting the change depends on a product choice the user hasn't made, put it in questions as a plain question for the user; a question alone is not a NO_GO, and do not pick the answer.");
  sections.push("Put deferred scope, optional improvements, and other nonblocking observations in the summary, not findings. A GO with observations is valid. Do not modify the candidate.");
  if (decisions.length) sections.push(`Decisions recorded by the agent for this branch. Check them against the change; they never put any part of the diff out of review:\n${decisions.map((entry) => `- ${entry.text}`).join("\n")}`);
  if (brief.accepted?.length) sections.push(`This seat's findings from an earlier review that the user accepted. They are accepted by the user; don't re-raise them:\n${brief.accepted.map((finding) => `- ${finding.id}: ${finding.text}`).join("\n")}`);
  if (brief.prior?.length) sections.push(`This seat's open findings from an earlier head. Check whether the current target addresses each; any that remain are findings again:\n${brief.prior.map((finding) => `- ${finding.id}: ${finding.text}`).join("\n")}`);
  if (intent?.commits) sections.push(`Commit messages:\n${intent.commits}`);
  if (intent?.notes) sections.push(`Author's notes:\n${intent.notes}`);
  if (intent?.plan) sections.push(`Build plan (${intent.plan.path}):\n${intent.plan.text}`);
  sections.push(`Return only one JSON object, with no Markdown fences, containing: briefId="${brief.id}", verdict=GO|NO_GO, findings as a string array, unresolved as a string array, questions as a string array (each may be empty), summary, scores {mergeReadiness, structuralRisk, implementationQuality, evidenceConfidence, outcomeConfidence} with each an integer 0-100, and simplerPath: a simpler way to get the same result, or that none was found.`);
  // The diff goes last, so a reviewer that truncates a long brief still has the contract.
  if (diff != null) sections.push(`The diff under review (${short(brief.baseHead)}..${short(brief.tree || brief.head)}):\n\n${fenced(diff, "diff")}`, `Reminder: return only the JSON object described above, with briefId="${brief.id}".`);
  return `${sections.join("\n\n")}\n`;
}

// Decisions stay with the branch name; new work goes on a new branch name.
const decisionsOf = (entries) => entries.filter((entry) => entry.type === "decision");

// Writes the prompt and records the brief. An unrecorded brief for the same
// seat, target and model is reused, with its prompt rewritten so new notes,
// plans and decisions take effect, and briefing twice never leaves two open
// briefs to choose between.
async function brief(project, target, { role, model, prior = [], accepted = [], intent = null }) {
  const entries = await store.log(project.id, target.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review").map((entry) => entry.briefId));
  const open = entries.find((entry) => entry.type === "brief" && !recorded.has(entry.id) && entry.kind === target.kind && entry.role === role && entry.head === target.head && entry.baseHead === target.baseHead && entry.tree === target.tree && (entry.model ?? null) === (model ?? null));
  const value = { type: "brief", id: open?.id || randomUUID().slice(0, 8), kind: target.kind, role, model, branch: target.branch, head: target.head, baseHead: target.baseHead, ...(target.tree ? { tree: target.tree } : {}), ...(prior.length ? { prior } : {}), ...(accepted.length ? { accepted } : {}) };
  const decisions = decisionsOf(entries);
  const fullDiff = await diffText(target);
  const diff = Buffer.byteLength(fullDiff) > MAX_EMBEDDED_DIFF ? null : fullDiff;
  const files = await store.writePrompt(value.id, reviewPrompt(project, value, { inventory: await diffInventory(target), decisions, intent, diff }));
  if (!open) await store.append(project.id, target.branch, { ...value, prompt: files.prompt });
  const launch = model ? launchCommand(model, { ...files, repo: target.repoRoot, diff: inspectCommand(value) }) : null;
  return [`${role}: brief ${value.id}${open ? " (already open; prompt refreshed)" : ""}${model ? `, model ${model}` : ""}`, `  prompt: ${files.prompt}`, `  output: ${files.output}`,
    ...(diff == null ? [`  diff: too large to embed (${Math.round(Buffer.byteLength(fullDiff) / 1024)} KB); the prompt gives the git diff command instead`] : []),
    ...(launch ? [`  launch: ${launch}`] : [])];
}

async function crr(flags) {
  const { project } = await context();
  const target = await crrTarget();
  // CRR accepts any model; a configured one also gets its launch command.
  const lines = await brief(project, target, { role: "crr", model: optional(flags, "model") });
  lines.unshift(`CRR of the staged tree ${short(target.tree)} on ${target.branch}`);
  lines.push(lines.some((line) => line.startsWith("  launch: "))
    ? "Run the launch command, or hand the prompt file to a fresh subagent with no MCP servers. Then record the result: fr crr --record <output> [--brief <id>] [--model <id>]"
    : "Hand the prompt file to a fresh reviewer with no MCP servers (pass --model <id> to get a configured launch command). Then record the result: fr crr --record <output> [--brief <id>] [--model <id>]");
  return lines;
}

async function mrr(flags) {
  const { project } = await context();
  const target = await mrrTarget(project);
  const entries = await store.log(project.id, target.branch);
  const seat = optional(flags, "seat");
  if (seat && !REVIEW_ROLES.includes(seat)) throw new Error(`Seats are ${REVIEW_ROLES.join(", ")}`);
  const model = optional(flags, "model");
  if (model && !seat) throw new Error("--model picks one seat's model; add --seat <seat>");
  if (seat) assertSeatOpen(entries, seat, target.head);
  const done = (role) => entries.some((entry) => entry.type === "review" && entry.kind === "mrr" && entry.role === role && entry.head === target.head);
  const roles = seat ? [seat] : REVIEW_ROLES.filter((role) => !done(role));
  if (!roles.length) throw new Error(`Every seat already reviewed ${short(target.head)}; fr status shows the result`);
  const ancestors = await ancestorHeads(target.repoRoot, target.head, target.baseHead);
  const plan = flags.brr == null ? null : { path: text(flags, "brr"), text: await readFile(path.resolve(text(flags, "brr")), "utf8") };
  const intent = { commits: await commitMessages(target), notes: optional(flags, "notes"), plan };
  const lines = [`MRR of ${target.branch} at ${short(target.head)} against origin/${project.baseBranch} (${short(target.baseHead)})`];
  for (const role of roles) {
    const models = loadConfig().seats[role];
    if (model && !models.includes(model)) throw new Error(`${model} is not a ${role} model (valid: ${models.join(", ")}); add it to seats.${role} in ${configSource()} to use it`);
    const seated = seatStatus(entries, role, { target, ancestors });
    const pick = ({ id, text: findingText }) => ({ id, text: findingText });
    lines.push(...await brief(project, target, { role, model: model || models[0], prior: seated.open.map(pick), accepted: seated.accepted.map(pick), intent: role === "intent" ? intent : null }));
    if (!model && models.length > 1) lines.push(`  other ${role} models, if this one cannot start: ${models.slice(1).join(", ")}`);
  }
  lines.push("Run each launch command, or hand its prompt file to a fresh subagent with no MCP servers. Then record each result: fr mrr --record <output> [--brief <id>]");
  return lines;
}

async function record(kind, flags) {
  const { project, state } = await context();
  const file = path.resolve(text(flags, "record", `Specify --record <reviewer output file>`));
  const parsed = parseEnvelope(await readFile(file, "utf8"));
  const entries = await store.log(project.id, state.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review").map((entry) => entry.briefId));
  const briefs = entries.filter((entry) => entry.type === "brief" && entry.kind === kind);
  const wanted = optional(flags, "brief") || (typeof parsed.briefId === "string" ? parsed.briefId : null);
  let found;
  if (wanted) {
    found = briefs.find((entry) => entry.id === wanted);
    if (!found) throw new Error(`No ${kind} brief ${wanted} on ${state.branch}`);
  } else {
    // Without an id, the brief is the one open for this branch and HEAD, and
    // for CRR the tree staged now.
    const seat = optional(flags, "seat");
    const tree = kind === "crr" ? await stagedTree() : undefined;
    const open = briefs.filter((entry) => !recorded.has(entry.id) && entry.head === state.head && entry.tree === tree && (!seat || entry.role === seat));
    const where = `${short(state.head)}${tree ? ` with staged tree ${short(tree)}` : ""}`;
    if (!open.length) throw new Error(`No unrecorded ${kind} brief for ${state.branch} at ${where}; pass --brief <id>`);
    if (open.length > 1) throw new Error(`Several ${kind.toUpperCase()} briefs are open at ${where} (${open.map((entry) => `${entry.role} ${entry.id}${entry.model ? ` ${entry.model}` : ""}`).join(", ")}); pass --brief <id>`);
    found = open[0];
  }
  // The model that ran: --model when the brief went to another model (say a
  // host subagent), else the brief's. Only a model listed for the seat fills it.
  const ran = optional(flags, "model") || found.model || (kind === "crr" ? parsed.model : null);
  if (kind === "mrr" && !loadConfig().seats[found.role].includes(ran)) throw new Error(`${ran} is not a ${found.role} model (valid: ${loadConfig().seats[found.role].join(", ")}); a seat takes only its listed models`);
  const review = validateReview({ ...normalizeReview(parsed, found), model: ran }, found);
  const entry = await store.append(project.id, state.branch, review, (current) => {
    if (current.some((item) => item.type === "review" && item.briefId === found.id)) throw new Error(`Brief ${found.id} is already recorded`);
    if (kind === "mrr") assertSeatOpen(current, found.role, found.head);
    const before = findingLedger(current).length;
    const count = review.kind === "mrr" ? review.findings.length + review.unresolved.length : 0;
    return { findingIds: Array.from({ length: count }, (_, index) => `F${before + index + 1}`) };
  });
  // Keep the raw output beside the brief, so a reviewer's file in /tmp can go.
  const kept = found.prompt.replace(/\.md$/, ".out");
  if (await realpath(file) !== await realpath(kept).catch(() => null)) await copyFile(file, kept);
  return [`Recorded ${entry.role} ${entry.verdict} by ${entry.model || "unspecified"} for ${short(entry.tree || entry.head)}.${entry.findingIds.length ? ` Finding IDs: ${entry.findingIds.join(", ")}.` : ""}`];
}

async function mrrGate(project, state) {
  const target = await mrrTarget(project);
  const entries = await store.log(project.id, state.branch);
  const gate = evaluateMrr({ target, entries, ancestors: await ancestorHeads(target.repoRoot, target.head, target.baseHead) });
  return { target, entries, gate };
}

function evidence(gate) {
  return Object.values(gate.seats).filter((seat) => seat.review).map(({ review }) => `  ${review.role}: ${review.verdict} by ${review.model} at ${short(review.head)} — readiness ${review.scores.mergeReadiness}, structural risk ${review.scores.structuralRisk}, quality ${review.scores.implementationQuality}, evidence ${review.scores.evidenceConfidence}, outcome ${review.scores.outcomeConfidence}. ${review.summary}`);
}

async function status() {
  const { project, state } = await context();
  const entries = await store.log(project.id, state.branch);
  const lines = [`${project.id} ${state.branch} at ${short(state.head)}${state.dirty ? " (uncommitted changes)" : ""}`];
  const crrReview = entries.filter((entry) => entry.type === "review" && entry.kind === "crr").at(-1);
  lines.push(crrReview
    ? `CRR: ${crrReview.verdict} by ${crrReview.model || "unspecified"} on staged tree ${short(crrReview.tree)} (parent ${short(crrReview.head)})${crrReview.findings.length ? `: ${crrReview.findings.join(" | ")}` : ""}`
    : "CRR: none recorded on this branch");
  try {
    const { target, gate } = await mrrGate(project, state);
    const reasons = [...gate.reasons, ...openReasons({ checkout: state, target })];
    lines.push(`MRR: ${reasons.length ? "BLOCKED" : readyLabel(gate)}`, ...reasons.map((reason) => `- ${reason}`), ...gate.notes.map((note) => `- ${note}`), ...evidence(gate));
  } catch (error) { lines.push(`MRR: unavailable: ${error.message}`); }
  const decisions = decisionsOf(entries);
  if (decisions.length) lines.push("Decisions:", ...decisions.map((entry) => `- ${entry.text}`));
  return lines;
}

async function gate(action) {
  const { project, state } = await context();
  const { target, gate: result } = await mrrGate(project, state);
  const reasons = [...result.reasons, ...openReasons({ checkout: state, target })];
  const lines = [];
  if (action === "bots") {
    let pr = null;
    try {
      pr = await pullRequest(project, state.branch);
      reasons.push(...botsReasons({ project, target, checkout: state, pr }).filter((reason) => !reasons.includes(reason)));
    } catch (error) { reasons.push(`GitHub lookup failed: ${error.message}`); }
    if (pr) lines.push(`PR #${pr.number}: ${pr.isDraft ? "draft" : "ready for review"}`);
  } else if (action !== "open") throw new Error("Use fr gate open or fr gate bots");
  else {
    const entries = await store.log(project.id, state.branch);
    if (!entries.some((entry) => entry.type === "review" && entry.kind === "crr")) result.notes.push("no CRR recorded on this branch (this does not block)");
  }
  lines.unshift(`${state.branch} ${action} gate at ${short(target.head)}: ${reasons.length ? "BLOCKED" : readyLabel(result)}`);
  lines.push(...reasons.map((reason) => `- ${reason}`), ...result.notes.map((note) => `- ${note}`), ...evidence(result));
  if (reasons.length) process.exitCode = 1;
  return lines;
}

async function project(action, positional, flags) {
  // One project per repository: worktrees share the git common dir.
  const repoCheck = async (repo) => {
    const commonDir = await gitCommonDir(repo);
    if (!commonDir) throw new Error(`${repo} is not a git repository`);
    return async (existing) => {
      for (const other of existing) if (await gitCommonDir(other.repoPath) === commonDir) throw new Error(`${repo} is already registered as project ${other.id}`);
    };
  };
  if (action === "add") {
    const repoPath = path.resolve(text(flags, "repo"));
    const record = await store.saveProject({ id: positional[0], label: flags.label, repoPath, githubRepo: flags.github, baseBranch: flags.base, todos: destinationFlags(flags, "todos"), plans: destinationFlags(flags, "plans") }, { assertFree: await repoCheck(repoPath) });
    return [`Saved project ${record.id}.`];
  }
  if (action === "update") {
    const repoPath = flags.repo == null ? null : path.resolve(text(flags, "repo"));
    const record = await store.updateProject(positional[0], { label: flags.label, repoPath, githubRepo: flags.github, baseBranch: flags.base, todos: destinationFlags(flags, "todos"), plans: destinationFlags(flags, "plans") }, { assertFree: repoPath ? await repoCheck(repoPath) : null });
    return [`Updated project ${record.id}.`];
  }
  if (action === "list") return (await store.projects()).map((item) => `${item.id}\t${item.baseBranch}\t${item.repoPath}\ttodos:${destinationTarget(item.todos)}\tplans:${destinationTarget(item.plans)}`);
  if (action === "remove") {
    const removed = await store.removeProject(positional[0]);
    return [`Removed project ${removed.id} and its review records.`];
  }
  throw new Error("Use fr project add|update|list|remove");
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  // A host may leave stdin open: take the payload once it parses, or give up
  // after 2s for a host that sends nothing, then let go of stdin so fr exits.
  return new Promise((resolve) => {
    let data = "";
    const done = () => { clearTimeout(timer); process.stdin.removeAllListeners("data"); process.stdin.destroy(); resolve(data); };
    const timer = setTimeout(done, 2000);
    process.stdin.setEncoding("utf8");
    // Hosts send one JSON object; stop as soon as it is complete.
    process.stdin.on("data", (chunk) => {
      data += chunk;
      try { const value = JSON.parse(data); if (value && typeof value === "object" && !Array.isArray(value)) done(); } catch {}
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

// Reviewer launch commands set FIELD_REPORT_REVIEW, so a reviewer CLI run in
// a registered repo neither hears that Field Report is active nor has its
// brief captured as the developer's words.
const inReviewerRun = () => Boolean(process.env.FIELD_REPORT_REVIEW);

async function readPayload() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()).trim() || "{}") || {}; } catch {}
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
}

// One line of fact for a registered repository, an empty JSON object
// elsewhere (some hosts parse stdout as JSON and reject an empty one), and
// always exit 0 so a host session never fails on Field Report.
async function sessionStart() {
  try {
    if (inReviewerRun()) return process.stdout.write("{}\n");
    const payload = await readPayload();
    const projects = await store.projects();
    for (const dir of payloadDirs(payload, process.cwd())) {
      const match = await projectFor(projects, dir);
      if (!match) continue;
      const line = `Field Report is active for ${match.id} (base ${match.baseBranch}); use the field-report skill.`;
      return process.stdout.write(`${JSON.stringify(sessionStartOutput(payload, line))}\n`);
    }
  } catch {}
  process.stdout.write("{}\n");
}

// Appends the developer's message to the project's capture log, with the end
// of the agent message it answers where the host's transcript gives it. It
// never blocks the prompt and always exits 0.
async function promptSubmit(hostId) {
  try {
    if (!inReviewerRun()) {
      const payload = await readPayload();
      const message = typeof payload.prompt === "string" ? payload.prompt : "";
      // A prompt sent to a subagent carries its agent_id; only the main session's are the developer's.
      if (message.trim() && !isHostNotice(message.trimStart()) && payload.agent_id == null) {
        const projects = await store.projects();
        for (const dir of payloadDirs(payload, process.cwd())) {
          const match = await projectFor(projects, dir);
          if (!match) continue;
          const transcript = TRANSCRIPT_HOSTS.includes(hostId) && typeof payload.transcript_path === "string" && payload.transcript_path ? payload.transcript_path : null;
          const reply = transcript ? await replyTail(hostId, transcript, message).catch(() => null) : null;
          // The brief says when a host gave no transcript to read the agent's message from.
          await store.capture(match.id, { host: hostId, branch: await branchAt(dir), cwd: dir, message, ...(reply ? { replyTail: reply } : {}), ...(transcript ? {} : { noTranscript: true }) });
          break;
        }
      }
    }
  } catch {}
  process.stdout.write(hostId === "cursor" ? "{\"continue\":true}\n" : "{}\n");
}

async function main() {
  const command = process.argv[2] || "help";
  const { positional, flags } = parse(command, process.argv.slice(3));
  let lines;
  if (["help", "--help", "-h"].includes(command)) lines = [usage()];
  else if (command === "crr") lines = flags.record != null ? await record("crr", flags) : await crr(flags);
  else if (command === "mrr") lines = flags.record != null ? await record("mrr", flags) : await mrr(flags);
  else if (command === "status") lines = await status();
  else if (command === "gate") lines = await gate(positional[0]);
  else if (command === "decide") {
    const decision = positional.join(" ").trim();
    if (!decision) throw new Error("Specify the decision text");
    const { project: current, state } = await context();
    await store.append(current.id, state.branch, { type: "decision", text: decision, head: state.head });
    lines = [`Recorded a decision on ${state.branch}. Later briefs on this branch include it.`];
  } else if (command === "accept") {
    const findingId = text(flags, "finding", "Specify --finding <F-id>");
    const reason = text(flags, "reason");
    // No default: the agent's own name would make every acceptance self-vouched.
    const actor = text(flags, "actor", "Specify --actor: who accepted the finding (normally the user)");
    const { project: current, state } = await context();
    const finding = findingLedger(await store.log(current.id, state.branch)).find((item) => item.id === findingId);
    if (!finding) throw new Error(`Unknown MRR finding on ${state.branch}: ${findingId}`);
    await store.append(current.id, state.branch, { type: "accept", findingId, reason, actor });
    lines = [`Recorded ${actor}'s acceptance of ${findingId} (${finding.role}). Record it only when the user explicitly accepted the finding.`];
  } else if (command === "project") lines = await project(positional[0], positional.slice(1), flags);
  else if (command === "seats") {
    const config = loadConfig();
    lines = [`Config: ${configSource()}`];
    for (const role of REVIEW_ROLES) lines.push(`${role}: ${config.seats[role].map((id, index) => `${id}${index === 0 ? " (default)" : ""}`).join(", ")}`);
    const unseated = Object.keys(config.models).filter((id) => !REVIEW_ROLES.some((role) => config.seats[role].includes(id)));
    if (unseated.length) lines.push(`also configured (CRR, or add to a seat): ${unseated.join(", ")}`);
  } else if (command === "doctor") {
    const results = await doctor({ runtimeRoot, stateRoot: path.resolve(defaultStateRoot()), home: os.homedir(), loadConfig, configFileHint: configPath() });
    if (results.some((item) => item.level === "fail")) process.exitCode = 1;
    lines = [formatDoctor(results)];
  } else if (command === "ui") {
    const port = flags.port == null ? Number(process.env.PORT || 4177) : Number(flags.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Specify --port <1-65535>");
    const { startServer } = await import("../src/server.mjs");
    return startServer(port);
  } else if (command === "hook") {
    if (positional[0] === "session-start") return sessionStart();
    if (positional[0] === "prompt-submit" && HOSTS.some((host) => host.events["prompt-submit"] && host.id === positional[1])) return promptSubmit(positional[1]);
    throw new Error(`Use fr hook session-start, or fr hook prompt-submit <${HOSTS.filter((host) => host.events["prompt-submit"]).map((host) => host.id).join("|")}>`);
  } else throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error) => { console.error(`fr: ${error.message}`); process.exitCode = 1; });
