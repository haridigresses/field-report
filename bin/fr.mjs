#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { access, copyFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeReview, parseEnvelope } from "../src/envelope.mjs";
import { assertSeatOpen, botsReasons, evaluateMrr, findingLedger, openReasons, gateVerdict, REVIEW_ROLES, seatStatus, validateReview } from "../src/policy.mjs";
import { ancestorHeads, branchAt, checkout, cloneHead, crrTarget, diffInventory, diffText, gitCommonDir, inspectCommand, linesChanged, mrrTarget, openPullRequest, projectFor, pullRequest, stagedTree } from "../src/repository.mjs";
import { configPath, configSource, launchCommand, loadConfig, SEAT_ROLES } from "../src/seats.mjs";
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
fr mrr [--seats <seat,...>] [--model <id>]
fr mrr --record <file> [--brief <id>] [--model <id>]
fr trr                                        a cold, unrecorded TRR brief and a launch command per seat's default model
fr status                                     CRR and MRR for this branch
fr gate open                                  READY, CARRIED or BLOCKED for MRR
fr gate bots                                  MRR plus the PR's checks and review threads
fr accept --finding <F-id> --reason <text> --actor <who>
fr skip --actor <who>                         record the developer's skip of a CARRIED rerun, for this HEAD only
fr project add <id> --repo <path> [--label <label>] [--github owner/repo] [--base main] [--todos github|linear|notion|ref] [--todos-reference <text>] [--plans repo|linear|notion|ref] [--plans-reference <text>]
fr project update <id> [same flags] [--clear-todos-reference] [--clear-plans-reference]
fr project list
fr project remove <id>
fr seats
fr doctor
fr ui [--port <n>]
fr hook session-start                         SessionStart hook: one line in a registered repo, else {}
fr hook prompt-submit <host>                  prompt-submit hook: keeps the developer's message in a registered repo

Seats: ${REVIEW_ROLES.join(", ")} on every MRR; ${SEAT_ROLES.filter((role) => !REVIEW_ROLES.includes(role)).join(", ")} when asked for. Field Report prints launch commands; it does not run reviewers, open pull requests, or merge.`;
}

// The flags each command takes: valued ones need a value, the rest take none.
const PROJECT_FLAGS = { valued: ["repo", "label", "github", "base", "todos", "todos-reference", "plans", "plans-reference"], bare: ["clear-todos-reference", "clear-plans-reference"] };
const FLAGS = {
  crr: { valued: ["model", "record", "brief"] },
  mrr: { valued: ["seats", "model", "record", "brief"] },
  accept: { valued: ["finding", "reason", "actor"] },
  skip: { valued: ["actor"] },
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
  design: `Design seat: ask these questions of the diff, against the spec (PR description) below.
1. Is any of this overengineering, or variance in product assumptions the developer did not specify or request?
2. Is this the simplest possible shape of implementation?
3. If you came into this in a vacuum, what would you slash / simplify / streamline, where the juice is not worth the squeeze, or a product decision is unnecessary and adds cruft or layers of logic that are not justified?
A piece the spec asks for is needed: judge how it is built, not whether it should exist. Do not invent product decisions.`,
  intent: "Intent seat: compare the diff against the spec (PR description) and the developer's own messages below. Does the change do what they ask, and only that? Look for requirements nobody stated, scope beyond the request, and behavior a user would not expect."
};

// Briefs carry the diff itself, so reviewers never need git. Past this size
// the brief gives the git command instead.
const MAX_EMBEDDED_DIFF = 300 * 1024;
// Intent briefs carry captured messages up to this size.
const CAPTURE_WINDOW = 200 * 1024;

function fenced(text, language) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n?$/, "\n")}${fence}`;
}

// The intent seat's messages: this branch's first, then other branches' by
// recency, up to the window. The rest are counted as left out.
function intentCaptures(captures, branch) {
  const ours = captures.filter((entry) => entry.branch === branch);
  const theirs = captures.filter((entry) => entry.branch !== branch);
  const kept = new Set();
  let size = 0;
  for (const entry of [...ours].reverse().concat([...theirs].reverse())) {
    const cost = Buffer.byteLength(entry.message) + Buffer.byteLength(entry.replyTail || "");
    if (kept.size && size + cost > CAPTURE_WINDOW) break;
    size += cost;
    kept.add(entry);
  }
  return { ours: ours.filter((entry) => kept.has(entry)), theirs: theirs.filter((entry) => kept.has(entry)).reverse(), omitted: captures.length - kept.size };
}

// Each message with when and on which branch it was sent, and the end of the
// agent message it answers, or a line saying the host didn't give it.
function renderCaptures(captures) {
  return captures.map((entry) => [
    `### ${entry.at}, sent from branch ${entry.branch || "unknown"}`,
    ...(entry.replyTail ? [`The agent's message it answers ended:\n${fenced(entry.replyTail, "text")}`] : []),
    ...(entry.noTranscript ? [`The host (${entry.host}) gave no transcript, so the agent's message this answers isn't shown.`] : []),
    `The developer wrote:\n${fenced(entry.message, "text")}`
  ].join("\n")).join("\n\n");
}

// The intent brief's messages, this branch's first.
function messageSections(brief, { ours, theirs, omitted }) {
  if (!ours.length && !theirs.length) return ["No messages from the developer were captured for this repository. Say so in the summary."];
  return [
    "The developer's own messages, captured as they were sent from sessions in this repository. The end of the agent message each one answers is there so short replies make sense; it is not the developer's view.",
    ours.length ? `Sent from branch ${brief.branch}, oldest first:\n\n${renderCaptures(ours)}` : `None were sent from branch ${brief.branch}.`,
    ...(theirs.length ? [`Sent from other branches, most recent first; use the ones that bear on this branch:\n\n${renderCaptures(theirs)}`] : []),
    ...(omitted ? [`${omitted} message${omitted === 1 ? " was" : "s were"} left out to fit this brief.`] : [])
  ];
}

// The spec section of a design or intent brief.
function specSection(role, spec) {
  if (spec.body) return `The spec (PR description), from pull request #${spec.number}:\n${fenced(spec.body, "markdown")}`;
  const without = role === "intent" ? "Work from the developer's messages, and say in the summary that there was no spec." : "Ask the questions of the diff alone, and say in the summary that there was no spec.";
  return `There is no spec for this branch: ${spec.missing}. ${without}`;
}

// A seat's rerun checks its own open findings and leaves accepted ones alone.
function earlierFindings(brief) {
  const list = (findings) => findings.map((finding) => `- ${finding.id}: ${finding.text}`).join("\n");
  return [
    ...(brief.accepted?.length ? [`This seat's findings from an earlier review that the developer accepted. They are accepted; don't re-raise them:\n${list(brief.accepted)}`] : []),
    ...(brief.prior?.length ? [`This seat's open findings from an earlier head. Account for every one by its ID: list it in resolved if the current target fixes it, or in stillPresent if it doesn't. Don't repeat a still-present finding in findings; findings are for new problems. A GO can't leave one still present:\n${list(brief.prior)}`] : [])
  ];
}

const RETURN_REVIEW = (brief) => `Return only one JSON object, with no Markdown fences, containing: briefId="${brief.id}", verdict=GO|NO_GO, findings as a string array, unresolved as a string array, questions as a string array (each may be empty),${brief.prior?.length ? " resolved and stillPresent as arrays of the earlier findings' IDs," : ""} summary, scores {mergeReadiness, structuralRisk, implementationQuality, evidenceConfidence, outcomeConfidence} with each an integer 0-100, and simplerPath: a simpler way to get the same result, or that none was found.`;

function reviewPrompt(project, brief, { inventory, diff, spec, captures }) {
  const target = brief.kind === "crr" ? `staged tree ${brief.tree} on top of ${brief.head}` : `head ${brief.head} against merge base ${brief.baseHead}`;
  const files = inventory.files.map((file) => `- ${file}`).join("\n") || "- none listed";
  const sections = [
    `Independently review ${project.id} branch ${brief.branch}: ${target}. You are the ${brief.role} reviewer${brief.model ? ` (${brief.model})` : ""} for brief ${brief.id}.`,
    RUBRIC[brief.role],
    diff == null
      ? `The diff is too large to include here. Inspect it with this read-only command:\n${inspectCommand(brief)}\nRead any file in the checkout for context.`
      : "The change under review is the exact diff at the end of this brief, after the return instructions. You don't need to run git; read any file in the checkout for context.",
    `Changed files (${inventory.files.length}; +${inventory.additions} −${inventory.deletions}):\n${files}`,
    "Try to falsify the change. A spec, where one is given, is context, not a limit on what to look at.",
    "Stay read-only. Do not run fr, use MCP servers, or ask for the author's conversation; the diff and the files in the checkout are your evidence. Do not defer to the author's framing, passing tests, or other reviewers."
  ];
  if (brief.kind === "mrr") sections.push("Findings are defects that should block this change: bugs, broken invariants, security or data problems, a piece that should not exist, or a change too broad to assess. Weigh likelihood and blast radius; an unlikely edge case that fails safely belongs in the summary. If accepting the change depends on a product choice the developer hasn't made, put it in questions as a plain question for the developer; a question alone is not a NO_GO, and do not pick the answer.");
  sections.push("Put deferred scope, optional improvements, and other nonblocking observations in the summary, not findings. A GO with observations is valid. Do not modify the candidate.");
  if (spec) sections.push(specSection(brief.role, spec));
  if (brief.role === "intent") sections.push(...messageSections(brief, captures));
  sections.push(...earlierFindings(brief), RETURN_REVIEW(brief));
  // The diff goes last, so a reviewer that truncates a long brief still has the contract.
  if (diff != null) sections.push(`The diff under review (${short(brief.baseHead)}..${short(brief.tree || brief.head)}):\n\n${fenced(diff, "diff")}`, `Reminder: return only the JSON object described above, with briefId="${brief.id}".`);
  return `${sections.join("\n\n")}\n`;
}

// First-use gets the repository at HEAD and nothing else.
function firstUsePrompt(brief, sandbox) {
  return `${[
    `Try out the project in ${sandbox}/repo, a fresh clone at commit ${brief.head}, as someone who has just come across it. You are the first-use reviewer${brief.model ? ` (${brief.model})` : ""} for brief ${brief.id}.`,
    "Work out from the repository what it is for, then use it for that purpose the way a new user would: set it up, run it, and try its main job on a small sample you make yourself.",
    `Work only inside ${sandbox}; you may write anything there, including sample repositories or files. Use the repository's own build, not a copy of it that may already be installed on this machine. Don't use MCP servers or ask anyone for help; the repository is all you have.`,
    "Report where you got stuck, what you had to guess, and whether you would use it.",
    "Findings are problems a user would hit: a step that fails, instructions that are wrong or missing, an error that doesn't say what to do. Each one blocks. Matters of taste belong in the summary. A GO with notes is valid.",
    ...earlierFindings(brief),
    RETURN_REVIEW(brief)
  ].join("\n\n")}\n`;
}

// One live brief per MRR seat: an older brief is void once a newer one for
// its seat exists, so it is neither reused nor recorded.
function newestBriefs(entries) {
  const newest = new Map();
  for (const entry of entries) if (entry.type === "brief" && entry.kind === "mrr") newest.set(entry.role, entry.id);
  return newest;
}
const isVoid = (entry, newest) => entry.kind === "mrr" && newest.get(entry.role) !== entry.id;

// Findings lists a brief carries; one that differs makes a new brief.
const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

// Records a brief and writes its prompt. An unrecorded brief for the same
// seat, target, model and earlier findings is reused with its prompt
// rewritten, so briefing twice never leaves two open briefs to choose between.
async function brief(project, target, { role, model, fields = {}, prompt, sandboxed = false }) {
  const entries = await store.log(project.id, target.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review").map((entry) => entry.briefId));
  const newest = newestBriefs(entries);
  const open = entries.find((entry) => entry.type === "brief" && !recorded.has(entry.id) && !isVoid(entry, newest) && entry.kind === target.kind && entry.role === role && entry.head === target.head && entry.baseHead === target.baseHead && entry.tree === target.tree && (entry.model ?? null) === (model ?? null) && same(entry.prior, fields.prior) && same(entry.accepted, fields.accepted));
  const value = { type: "brief", id: open?.id || randomUUID().slice(0, 8), kind: target.kind, role, model, branch: target.branch, head: target.head, baseHead: target.baseHead, ...(target.tree ? { tree: target.tree } : {}), ...fields };
  // First-use works in a fresh clone, removed when its review is recorded or
  // its brief is void. A reused brief keeps its clone: a reviewer may be
  // working in it.
  const sandbox = !sandboxed ? null
    : open?.sandbox && await access(open.sandbox).then(() => true, () => false) ? open.sandbox
    : await cloneHead(target, path.join(store.root, "sandboxes", value.id));
  const notes = [];
  const files = await store.writePrompt(value.id, await prompt(value, { sandbox, notes }));
  const launch = model ? launchCommand(model, { ...files, repo: target.repoRoot, diff: inspectCommand(value), sandbox }) : null;
  if (!open) {
    await store.append(project.id, target.branch, { ...value, prompt: files.prompt, ...(sandbox ? { sandbox } : {}) });
    // The seat's earlier open brief is void now; its sandbox clone can go.
    const voided = entries.find((entry) => entry.type === "brief" && entry.kind === "mrr" && entry.role === role && entry.id === newest.get(role) && !recorded.has(entry.id));
    if (voided?.sandbox) await rm(voided.sandbox, { recursive: true, force: true });
  }
  return [`${role}: brief ${value.id}${open ? " (already open; prompt refreshed)" : ""}${model ? `, model ${model}` : ""}`, `  prompt: ${files.prompt}`, `  output: ${files.output}`,
    ...(sandbox ? [`  sandbox: ${sandbox}`] : []), ...notes, ...(launch ? [`  launch: ${launch}`] : [])];
}

// A review brief carries the diff unless it is too large.
const reviewBrief = (project, target, extra = {}) => async (value, { notes }) => {
  const fullDiff = await diffText(target);
  const diff = Buffer.byteLength(fullDiff) > MAX_EMBEDDED_DIFF ? null : fullDiff;
  if (diff == null) notes.push(`  diff: too large to embed (${Math.round(Buffer.byteLength(fullDiff) / 1024)} KB); the prompt gives the git diff command instead`);
  return reviewPrompt(project, value, { inventory: await diffInventory(target), diff, captures: null, ...extra });
};

async function crr(flags) {
  const { project } = await context();
  const target = await crrTarget();
  // CRR accepts any model; a configured one also gets its launch command.
  const lines = await brief(project, target, { role: "crr", model: optional(flags, "model"), prompt: reviewBrief(project, target) });
  lines.unshift(`CRR of the staged tree ${short(target.tree)} on ${target.branch}`);
  lines.push(lines.some((line) => line.startsWith("  launch: "))
    ? "Run the launch command, or hand the prompt file to a fresh subagent with no MCP servers. Then record the result: fr crr --record <output> [--brief <id>] [--model <id>]"
    : "Hand the prompt file to a fresh reviewer with no MCP servers (pass --model <id> to get a configured launch command). Then record the result: fr crr --record <output> [--brief <id>] [--model <id>]");
  return lines;
}

// The spec is the description of the branch's open pull request. A failed
// lookup is a warning, and the briefs go out saying there is no spec.
async function readSpec(project, target, lines) {
  try {
    const pr = await openPullRequest(project, target.branch, target.repoRoot);
    if (!pr) return { missing: "no open pull request was found for it" };
    if (!pr.body.trim()) return { missing: `pull request #${pr.number} has no description` };
    lines.push(`Spec: the description of pull request #${pr.number}.`);
    return pr;
  } catch (error) {
    lines.push(`Warning: could not read the pull request for ${target.branch}, so the briefs have no spec: ${error.message.split("\n")[0]}`);
    return { missing: "its pull request could not be read" };
  }
}

async function mrr(flags) {
  const { project } = await context();
  const target = await mrrTarget(project);
  const config = loadConfig();
  const entries = await store.log(project.id, target.branch);
  const chosen = flags.seats == null ? null : [...new Set(text(flags, "seats").split(",").map((role) => role.trim()).filter(Boolean))];
  if (chosen && !chosen.length) throw new Error(`Specify --seats <seat,...>; seats are ${SEAT_ROLES.join(", ")}`);
  for (const role of chosen || []) {
    if (!SEAT_ROLES.includes(role)) throw new Error(`Seats are ${SEAT_ROLES.join(", ")}`);
    if (!config.seats[role]) throw new Error(`seats.${role} lists no models in ${configSource()}`);
    assertSeatOpen(entries, role, target.head);
  }
  const model = optional(flags, "model");
  if (model && chosen?.length !== 1) throw new Error("--model picks one seat's model; name only that seat with --seats <seat>");
  const done = (role) => entries.some((entry) => entry.type === "review" && entry.kind === "mrr" && entry.role === role && entry.head === target.head);
  const roles = chosen || REVIEW_ROLES.filter((role) => !done(role));
  if (!roles.length) throw new Error(`Every seat already reviewed ${short(target.head)}; fr status shows the result`);
  const lines = [`MRR of ${target.branch} at ${short(target.head)} against origin/${project.baseBranch} (${short(target.baseHead)})`];
  const spec = roles.some((role) => ["design", "intent"].includes(role)) ? await readSpec(project, target, lines) : null;
  const captures = roles.includes("intent") ? intentCaptures(await store.captures(project.id), target.branch) : null;
  const ancestors = await ancestorHeads(target.repoRoot, target.head, target.baseHead);
  for (const role of roles) {
    const models = config.seats[role];
    if (model && !models.includes(model)) throw new Error(`${model} is not a ${role} model (valid: ${models.join(", ")}); add it to seats.${role} in ${configSource()} to use it`);
    const seated = seatStatus(entries, role, { target, ancestors });
    const pick = ({ id, text: findingText }) => ({ id, text: findingText });
    const fields = { ...(seated.open.length ? { prior: seated.open.map(pick) } : {}), ...(seated.accepted.length ? { accepted: seated.accepted.map(pick) } : {}) };
    const prompt = role === "first-use" ? (value, { sandbox }) => firstUsePrompt(value, sandbox)
      : reviewBrief(project, target, { spec: ["design", "intent"].includes(role) ? spec : null, captures: role === "intent" ? captures : null });
    lines.push(...await brief(project, target, { role, model: model || models[0], fields, prompt, sandboxed: role === "first-use" }));
    if (!model && models.length > 1) lines.push(`  other ${role} models, if this one cannot start: ${models.slice(1).join(", ")}`);
  }
  lines.push(roles.includes("first-use")
    ? "Run each launch command. A review seat's prompt file may instead go to a fresh subagent with no MCP servers, but run first-use only with its printed command: a subagent isn't contained. Then record each result: fr mrr --record <output> [--brief <id>]"
    : "Run each launch command, or hand its prompt file to a fresh subagent with no MCP servers. Then record each result: fr mrr --record <output> [--brief <id>]");
  return lines;
}

// TRR is fully cold: the rubric and the diff, nothing else. It isn't recorded.
const TRR_RUBRIC = `Do not review correctness, tests, or security except where they exist only to support unjustified machinery.
1. Is any of this overengineering, or variance in product assumptions the developer did not specify or request?
2. Is this the simplest possible shape of implementation?
3. If you came into this in a vacuum, what would you slash / simplify / streamline, where the juice is not worth the squeeze, or a product decision is unnecessary and adds cruft or layers of logic that are not justified?
4. For that simpler shape: stay on this branch, or rebuild? Say which, and why. Stay on this branch only if the current commits can be edited into that shape. Call for a rebuild if the accumulated mechanism should be discarded and started over.
Separate blockers-to-slash from optional taste. Do not invent product decisions.
Stay read-only and do not use MCP servers. Reply in prose.`;

async function trr() {
  const { project } = await context();
  const target = await mrrTarget(project);
  const id = randomUUID().slice(0, 8);
  const fullDiff = await diffText(target);
  const embedded = Buffer.byteLength(fullDiff) <= MAX_EMBEDDED_DIFF;
  const prompt = [
    embedded
      ? "Independently assess the exact diff below as if you had never seen the branch, the author's conversation, or prior reviews. You don't need to run git; read any file in the checkout for context."
      : `Independently assess the exact diff as if you had never seen the branch, the author's conversation, or prior reviews. Inspect it with this read-only command:\n${inspectCommand(target)}\nRead any file in the checkout for context.`,
    TRR_RUBRIC,
    ...(embedded ? [`The diff (${short(target.baseHead)}..${short(target.head)}):\n\n${fenced(fullDiff, "diff")}`] : [])
  ].join("\n\n");
  const files = await store.writePrompt(`trr-${id}`, `${prompt}\n`);
  const lines = [`TRR of ${target.branch} at ${short(target.head)} against origin/${project.baseBranch} (${short(target.baseHead)}), not recorded`, `  prompt: ${files.prompt}`,
    ...(embedded ? [] : [`  diff: too large to embed (${Math.round(Buffer.byteLength(fullDiff) / 1024)} KB); the prompt gives the git diff command instead`])];
  // One reviewer per panel seat: each seat's default model.
  const config = loadConfig();
  for (const model of [...new Set(REVIEW_ROLES.map((role) => config.seats[role][0]))]) {
    const output = files.output.replace(/\.out$/, `-${model}.out`);
    lines.push(`${model}:`, `  output: ${output}`, `  launch: ${launchCommand(model, { prompt: files.prompt, output, repo: target.repoRoot, diff: inspectCommand(target) })}`);
  }
  lines.push("Run each launch command and present each writeup, with its stay-or-rebuild call, under its own heading. Nothing is recorded.");
  return lines;
}

async function record(kind, flags) {
  const { project, state } = await context();
  const file = path.resolve(text(flags, "record", `Specify --record <reviewer output file>`));
  const parsed = parseEnvelope(await readFile(file, "utf8"));
  const entries = await store.log(project.id, state.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review").map((entry) => entry.briefId));
  const briefs = entries.filter((entry) => entry.type === "brief" && entry.kind === kind);
  const newest = newestBriefs(entries);
  const wanted = optional(flags, "brief") || (typeof parsed.briefId === "string" ? parsed.briefId : null);
  let found;
  if (wanted) {
    found = briefs.find((entry) => entry.id === wanted);
    if (!found) throw new Error(`No ${kind} brief ${wanted} on ${state.branch}`);
    if (!recorded.has(found.id) && isVoid(found, newest)) throw new Error(`Brief ${found.id} is void: ${found.role} was briefed again as ${newest.get(found.role)}; record that brief's review instead`);
  } else {
    // Without an id, the brief is the one open for this branch and HEAD, and
    // for CRR the tree staged now.
    const tree = kind === "crr" ? await stagedTree() : undefined;
    const open = briefs.filter((entry) => !recorded.has(entry.id) && !isVoid(entry, newest) && entry.head === state.head && entry.tree === tree);
    const where = `${short(state.head)}${tree ? ` with staged tree ${short(tree)}` : ""}`;
    if (!open.length) throw new Error(`No unrecorded ${kind} brief for ${state.branch} at ${where}; pass --brief <id>`);
    if (open.length > 1) throw new Error(`Several ${kind.toUpperCase()} briefs are open at ${where} (${open.map((entry) => `${entry.role} ${entry.id}${entry.model ? ` ${entry.model}` : ""}`).join(", ")}); pass --brief <id>`);
    found = open[0];
  }
  // The model that ran: --model when the brief went to another model (say a
  // host subagent), else the brief's. Only a model listed for the seat fills it.
  const ran = optional(flags, "model") || found.model || (kind === "crr" ? parsed.model : null);
  const listed = loadConfig().seats[found.role] || [];
  if (kind === "mrr" && !listed.includes(ran)) throw new Error(`${ran} is not a ${found.role} model (valid: ${listed.join(", ") || "none"}); a seat takes only its listed models`);
  const review = validateReview({ ...normalizeReview(parsed, found), model: ran }, found);
  const entry = await store.append(project.id, state.branch, review, (current) => {
    if (current.some((item) => item.type === "review" && item.briefId === found.id)) throw new Error(`Brief ${found.id} is already recorded`);
    if (isVoid(found, newestBriefs(current))) throw new Error(`Brief ${found.id} is void: ${found.role} was briefed again meanwhile`);
    if (kind === "mrr") assertSeatOpen(current, found.role, found.head);
    const before = findingLedger(current).length;
    const count = review.kind === "mrr" ? review.findings.length + review.unresolved.length : 0;
    return { findingIds: Array.from({ length: count }, (_, index) => `F${before + index + 1}`) };
  });
  // Keep the raw output beside the brief, so a reviewer's file in /tmp can go.
  const kept = found.prompt.replace(/\.md$/, ".out");
  if (await realpath(file) !== await realpath(kept).catch(() => null)) await copyFile(file, kept);
  if (found.sandbox) await rm(found.sandbox, { recursive: true, force: true });
  return [`Recorded ${entry.role} ${entry.verdict} by ${entry.model || "unspecified"} for ${short(entry.tree || entry.head)}.${entry.findingIds.length ? ` Finding IDs: ${entry.findingIds.join(", ")}.` : ""}${entry.stillPresent?.length ? ` Still present: ${entry.stillPresent.join(", ")}.` : ""}${entry.resolved?.length ? ` Resolved: ${entry.resolved.join(", ")}.` : ""}`];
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

// Each carried seat, with the lines changed since its review.
async function carriedSeats(carried, target) {
  return Promise.all(carried.map(async (seat) => ({ role: seat.role, head: seat.head, linesChanged: await linesChanged(target.repoRoot, seat.head, target.head) })));
}

const describeCarried = (seats) => seats.map((seat) => `${seat.role} reviewed ${short(seat.head)}, ${seat.linesChanged} line${seat.linesChanged === 1 ? "" : "s"} changed since`).join("; ");

// The gate's first line: READY, BLOCKED, or CARRIED naming each seat that
// relies on an earlier commit and how many lines changed since.
async function gateLine(result, reasons, target, entries) {
  const skip = entries.filter((entry) => entry.type === "skip" && entry.head === target.head).at(-1) || null;
  const verdict = gateVerdict(result, reasons, skip);
  const seats = describeCarried(await carriedSeats(verdict.carried, target));
  if (verdict.word === "BLOCKED") return { word: verdict.word, line: "BLOCKED", notes: !seats ? [] : [skip ? `carried, rerun skipped by ${skip.actor} for this HEAD: ${seats}` : `carried, to rerun once unblocked: ${seats}`] };
  if (!verdict.carried.length) return { word: verdict.word, line: "READY on this HEAD", notes: [] };
  return { word: verdict.word, notes: [], line: verdict.word === "READY" ? `READY (rerun skipped by ${skip.actor} for this HEAD; ${seats})` : `CARRIED: ${seats}. Rerun those seats, or record the developer's decision to skip with fr skip --actor <name>` };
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
    const { line, notes } = await gateLine(gate, reasons, target, entries);
    lines.push(`MRR: ${line}`, ...reasons.map((reason) => `- ${reason}`), ...[...notes, ...gate.notes].map((note) => `- ${note}`), ...evidence(gate));
  } catch (error) { lines.push(`MRR: unavailable: ${error.message}`); }
  return lines;
}

async function gate(action) {
  const { project, state } = await context();
  const { target, entries, gate: result } = await mrrGate(project, state);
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
    if (!entries.some((entry) => entry.type === "review" && entry.kind === "crr")) result.notes.push("no CRR recorded on this branch (this does not block)");
  }
  const { word, line, notes } = await gateLine(result, reasons, target, entries);
  result.notes.unshift(...notes);
  lines.unshift(`${state.branch} ${action} gate at ${short(target.head)}: ${line}`);
  lines.push(...reasons.map((reason) => `- ${reason}`), ...result.notes.map((note) => `- ${note}`), ...evidence(result));
  if (word !== "READY") process.exitCode = 1;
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
  else if (command === "trr") lines = await trr();
  else if (command === "status") lines = await status();
  else if (command === "gate") lines = await gate(positional[0]);
  else if (command === "skip") {
    // No default: the developer decides to skip a rerun, not the agent.
    const actor = text(flags, "actor", "Specify --actor: the developer who decided to skip the rerun");
    const { project: current, state } = await context();
    const { target, entries, gate: result } = await mrrGate(current, state);
    const skipped = entries.some((entry) => entry.type === "skip" && entry.head === target.head);
    const verdict = gateVerdict(result, [...result.reasons, ...openReasons({ checkout: state, target })], skipped);
    if (verdict.word !== "CARRIED") throw new Error(`The gate is ${verdict.word} at ${short(target.head)}; a skip applies only when it is CARRIED`);
    const carried = await carriedSeats(verdict.carried, target);
    await store.append(current.id, state.branch, { type: "skip", head: target.head, actor, carried });
    lines = [`Recorded ${actor}'s skip of the rerun for ${short(target.head)} (${describeCarried(carried)}). A new commit needs the seats again. Record it only when the developer decided to skip.`];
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
    for (const role of SEAT_ROLES.filter((item) => config.seats[item])) lines.push(`${role}${REVIEW_ROLES.includes(role) ? "" : " (when asked for)"}: ${config.seats[role].map((id, index) => `${id}${index === 0 ? " (default)" : ""}`).join(", ")}`);
    const unseated = Object.keys(config.models).filter((id) => !Object.values(config.seats).some((ids) => ids.includes(id)));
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
