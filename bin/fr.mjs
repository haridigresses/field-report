#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { access, copyFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeReview, parseEnvelope, parsePurpose } from "../src/envelope.mjs";
import { assertSeatOpen, botsReasons, evaluateMrr, findingLedger, openReasons, readyLabel, REVIEW_ROLES, seatStatus, validateReview } from "../src/policy.mjs";
import { ancestorHeads, branchAt, checkout, cloneHead, crrTarget, diffInventory, diffText, gitCommonDir, inspectCommand, mrrTarget, projectFor, pullRequest, stagedTree } from "../src/repository.mjs";
import { configPath, configSource, launchCommand, loadConfig } from "../src/seats.mjs";
import { createStore, defaultStateRoot, destinationTarget } from "../src/store.mjs";
import { doctor, formatDoctor } from "../src/doctor.mjs";
import { HOSTS, payloadDirs, sessionStartOutput } from "../src/hosts.mjs";
import { isHostNotice, replyTail } from "../src/capture.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = createStore();
const short = (sha) => String(sha || "").slice(0, 12);

function usage() {
  return `Field Report: review evidence for the current branch

fr crr [--model <id>]                         brief a review of the staged tree
fr crr --record <file> [--brief <id>] [--model <id>]
fr mrr [--seats <seat,...>] [--model <id>] [--brr <plan path>]
fr mrr --record <file> [--brief <id>] [--model <id>]
fr status                                     CRR, MRR and the purpose statement for this branch
fr gate open                                  READY or BLOCKED for MRR
fr gate bots                                  MRR plus the PR's checks and review threads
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
  mrr: { valued: ["seats", "model", "brr", "record", "brief"] },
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
  design: "Design seat: does each piece of the change serve the developer's purpose for this branch, and is it the simplest way to? Would you pick this mechanism from scratch, and does it respect existing boundaries? A piece that doesn't serve the purpose is a finding even if someone asked for it.",
  intent: "Intent seat: does the change do what the developer asked, in their own messages below, and only that? Look for requirements nobody stated, scope beyond the request, and behavior a user would not expect."
};

// Briefs carry the diff itself, so reviewers never need git. Past this size
// the brief gives the git command instead.
const MAX_EMBEDDED_DIFF = 300 * 1024;
// Intent briefs, and the first purpose brief on a branch, carry the most recent captured messages up to this size.
const CAPTURE_WINDOW = 200 * 1024;

function fenced(text, language) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text.replace(/\n?$/, "\n")}${fence}`;
}

function recentCaptures(captures) {
  const kept = [];
  let size = 0;
  for (const entry of [...captures].reverse()) {
    size += Buffer.byteLength(entry.message) + Buffer.byteLength(entry.replyTail || "");
    if (kept.length && size > CAPTURE_WINDOW) break;
    kept.unshift(entry);
  }
  return kept;
}

// Each message with when and on which branch it was sent, and the end of the
// agent message it answers where the host gave one.
function renderCaptures(captures) {
  return captures.map((entry) => [
    `### ${entry.at}, sent from branch ${entry.branch || "unknown"}`,
    ...(entry.replyTail ? [`The agent's message it answers ended:\n${fenced(entry.replyTail, "text")}`] : []),
    `The developer wrote:\n${fenced(entry.message, "text")}`
  ].join("\n")).join("\n\n");
}

// A seat's rerun checks its own open findings and leaves accepted ones alone.
function earlierFindings(brief) {
  const list = (findings) => findings.map((finding) => `- ${finding.id}: ${finding.text}`).join("\n");
  return [
    ...(brief.accepted?.length ? [`This seat's findings from an earlier review that the developer accepted. They are accepted; don't re-raise them:\n${list(brief.accepted)}`] : []),
    ...(brief.prior?.length ? [`This seat's open findings from an earlier head. Check whether the current target addresses each; any that remain are findings again:\n${list(brief.prior)}`] : [])
  ];
}

const RETURN_REVIEW = (brief) => `Return only one JSON object, with no Markdown fences, containing: briefId="${brief.id}", verdict=GO|NO_GO, findings as a string array, unresolved as a string array, questions as a string array (each may be empty), summary, scores {mergeReadiness, structuralRisk, implementationQuality, evidenceConfidence, outcomeConfidence} with each an integer 0-100, and simplerPath: a simpler way to get the same result, or that none was found.`;

function reviewPrompt(project, brief, { inventory, diff, captures, purpose }) {
  const target = brief.kind === "crr" ? `staged tree ${brief.tree} on top of ${brief.head}` : `head ${brief.head} against merge base ${brief.baseHead}`;
  const files = inventory.files.map((file) => `- ${file}`).join("\n") || "- none listed";
  const sections = [
    `Independently review ${project.id} branch ${brief.branch}: ${target}. You are the ${brief.role} reviewer${brief.model ? ` (${brief.model})` : ""} for brief ${brief.id}.`,
    RUBRIC[brief.role],
    diff == null
      ? `The diff is too large to include here. Inspect it with this read-only command:\n${inspectCommand(brief)}\nRead any file in the checkout for context.`
      : "The change under review is the exact diff at the end of this brief, after the return instructions. You don't need to run git; read any file in the checkout for context.",
    `Changed files (${inventory.files.length}; +${inventory.additions} −${inventory.deletions}):\n${files}`,
    "Judge the change against the repository's spec (its README and any spec documents it names). For each piece, ask whether it should exist before asking whether it is built correctly.",
    "Stay read-only. Do not run fr, use MCP servers, or ask for the author's conversation; the diff and the files in the checkout are your evidence. Do not defer to the author's framing, passing tests, or other reviewers."
  ];
  if (brief.kind === "mrr") sections.push("Findings are defects that should block this change: bugs, broken invariants, security or data problems, a piece that should not exist, or a change too broad to assess. Weigh likelihood and blast radius; an unlikely edge case that fails safely belongs in the summary. If accepting the change depends on a product choice the developer hasn't made, put it in questions as a plain question for the developer; a question alone is not a NO_GO, and do not pick the answer.");
  sections.push("Put deferred scope, optional improvements, and other nonblocking observations in the summary, not findings. A GO with observations is valid. Do not modify the candidate.");
  if (brief.role === "design") sections.push(purpose
    ? `The developer's purpose for this branch, written by a separate model from the developer's own captured messages and shown to the developer:\n${fenced(purpose, "text")}`
    : "There is no purpose statement on this branch yet. Judge the design without one, and say so in the summary.");
  if (brief.role === "intent") sections.push(captures.length
    ? `The developer's own messages, captured as they were sent from sessions in this repository, oldest first. Each is labelled with the branch it was sent from; use the ones that bear on this branch.\n\n${renderCaptures(captures)}`
    : "No messages from the developer were captured for this repository. Judge what the change appears to be for, and say in the summary that you had none.");
  sections.push(...earlierFindings(brief), RETURN_REVIEW(brief));
  // The diff goes last, so a reviewer that truncates a long brief still has the contract.
  if (diff != null) sections.push(`The diff under review (${short(brief.baseHead)}..${short(brief.tree || brief.head)}):\n\n${fenced(diff, "diff")}`, `Reminder: return only the JSON object described above, with briefId="${brief.id}".`);
  return `${sections.join("\n\n")}\n`;
}

// First-use gets the repository at HEAD and nothing else: no diff, no purpose.
function firstUsePrompt(project, brief, sandbox) {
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

function purposePrompt(project, brief, { previous, captures, plan }) {
  const sections = [
    `Write the purpose statement for branch ${brief.branch} of ${project.id}: what the developer appears to want from this branch, and why. You are the purpose writer${brief.model ? ` (${brief.model})` : ""} for brief ${brief.id}.`,
    "Work only from the developer's own words below. The end of the agent message each one answers is there so short replies like \"yes, do it\" make sense; it is not the developer's view, and the agent's framing is not evidence of what the developer wants. The messages come from every session in this repository, each labelled with the branch it was sent from; use the ones that bear on this branch.",
    "Write a few plain sentences, without headings or lists. Say what the developer wants and why, not how it is built. Don't add requirements the developer didn't state.",
    "Don't run commands or read files; everything you need is here."
  ];
  if (previous) sections.push(`The current statement, which the developer has seen:\n${fenced(previous, "text")}\nUpdate it only where the messages below change or add to it. If they don't, return null.`);
  if (plan) sections.push(`A build plan the developer signed off (${plan.path}):\n${fenced(plan.text, "markdown")}`);
  sections.push(`${previous ? "Messages captured since the statement was written" : "The developer's most recent messages"}, oldest first:\n\n${renderCaptures(captures)}`);
  sections.push(`Return only one JSON object, with no Markdown fences: {"briefId": "${brief.id}", "statement": <the statement as one string${previous ? ", or null when it is unchanged" : ""}>}.`);
  return `${sections.join("\n\n")}\n`;
}

// Records a brief and writes its prompt. An unrecorded brief for the same
// kind, seat, target and model (and, for purpose, the same messages) is
// reused with its prompt rewritten, so briefing twice never leaves two open
// briefs to choose between.
async function brief(project, target, { kind = target.kind, role, model, fields = {}, prompt, sandboxed = false }) {
  const entries = await store.log(project.id, target.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review" || entry.type === "purpose").map((entry) => entry.briefId));
  const open = entries.find((entry) => entry.type === "brief" && !recorded.has(entry.id) && entry.kind === kind && entry.role === role && entry.head === target.head && entry.baseHead === target.baseHead && entry.tree === target.tree && (entry.model ?? null) === (model ?? null) && (entry.through ?? null) === (fields.through ?? null));
  const value = { type: "brief", id: open?.id || randomUUID().slice(0, 8), kind, role, model, branch: target.branch, head: target.head, baseHead: target.baseHead, ...(target.tree ? { tree: target.tree } : {}), ...fields };
  // First-use works in a fresh clone, removed when its review is recorded. A
  // reused brief keeps its clone: a reviewer may be working in it.
  const sandbox = !sandboxed ? null
    : open?.sandbox && await access(open.sandbox).then(() => true, () => false) ? open.sandbox
    : await cloneHead(target, path.join(store.root, "sandboxes", value.id));
  const notes = [];
  const files = await store.writePrompt(value.id, await prompt(value, { sandbox, notes }));
  const launch = model ? launchCommand(model, { ...files, repo: target.repoRoot, diff: inspectCommand(value), sandbox }) : null;
  if (!open) await store.append(project.id, target.branch, { ...value, prompt: files.prompt, ...(sandbox ? { sandbox } : {}) });
  return [`${role}: brief ${value.id}${open ? " (already open; prompt refreshed)" : ""}${model ? `, model ${model}` : ""}`, `  prompt: ${files.prompt}`, `  output: ${files.output}`,
    ...(sandbox ? [`  sandbox: ${sandbox}`] : []), ...notes, ...(launch ? [`  launch: ${launch}`] : [])];
}

// A review brief carries the diff unless it is too large.
const reviewBrief = (project, target, captures, purpose) => async (value, { notes }) => {
  const fullDiff = await diffText(target);
  const diff = Buffer.byteLength(fullDiff) > MAX_EMBEDDED_DIFF ? null : fullDiff;
  if (diff == null) notes.push(`  diff: too large to embed (${Math.round(Buffer.byteLength(fullDiff) / 1024)} KB); the prompt gives the git diff command instead`);
  return reviewPrompt(project, value, { inventory: await diffInventory(target), diff, captures, purpose });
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

const latestPurpose = (entries) => entries.filter((entry) => entry.type === "purpose").at(-1) || null;

async function mrr(flags) {
  const { project } = await context();
  const target = await mrrTarget(project);
  const config = loadConfig();
  const entries = await store.log(project.id, target.branch);
  const chosen = flags.seats == null ? null : [...new Set(text(flags, "seats").split(",").map((role) => role.trim()).filter(Boolean))];
  for (const role of chosen || []) {
    if (!REVIEW_ROLES.includes(role)) throw new Error(`Seats are ${REVIEW_ROLES.join(", ")}`);
    if (!config.seats[role]) throw new Error(`seats.${role} lists no models in ${configSource()}`);
    assertSeatOpen(entries, role, target.head);
  }
  // --model picks the model for one named seat, or, without --seats, for the purpose step.
  const model = optional(flags, "model");
  if (model && chosen && chosen.length !== 1) throw new Error("--model picks one seat's model; name only that seat with --seats <seat>");
  const done = (role) => entries.some((entry) => entry.type === "review" && entry.kind === "mrr" && entry.role === role && entry.head === target.head);
  const roles = chosen || config.panel.filter((role) => !done(role));
  if (!roles.length) throw new Error(`Every seat already reviewed ${short(target.head)}; fr status shows the result`);
  const captures = await store.captures(project.id);
  const lines = [`MRR of ${target.branch} at ${short(target.head)} against origin/${project.baseBranch} (${short(target.baseHead)})`];
  let purpose = latestPurpose(entries);

  // On a full MRR that runs design, the purpose statement comes first: written
  // from the messages captured since the last one, or the most recent ones.
  if (!chosen && roles.includes("design")) {
    if (!captures.length) lines.push("No messages from the developer are captured for this repository, so there is no purpose step; design runs without a purpose statement.");
    else {
      // New messages bring the statement back only while it awaits the
      // developer's reply, or once per new head; an unchanged statement on
      // this head goes straight to the seats, so chatter elsewhere in the
      // repository can't hold them up.
      const fresh = purpose ? captures.filter((entry) => entry.at > purpose.through) : captures;
      if (fresh.length && (!purpose || purpose.changed || purpose.head !== target.head)) {
        const plan = flags.brr == null ? null : { path: text(flags, "brr"), text: await readFile(path.resolve(text(flags, "brr")), "utf8") };
        // An update carries every message since the statement, because the
        // statement records them all as read; only the first run is windowed.
        const shown = purpose ? fresh : recentCaptures(fresh);
        if (model && !config.purpose.includes(model)) throw new Error(`${model} is not a purpose model (valid: ${config.purpose.join(", ")}); add it to purpose in ${configSource()} to use it`);
        lines.push(...await brief(project, target, { kind: "purpose", role: "purpose", model: model || config.purpose[0], fields: { through: fresh.at(-1).at }, prompt: (value) => purposePrompt(project, value, { previous: purpose?.statement, captures: shown, plan }) }));
        if (!model && config.purpose.length > 1) lines.push(`  other purpose models, if this one cannot start (fr mrr --model <id>): ${config.purpose.slice(1).join(", ")}`);
        lines.push("First the purpose statement: run the launch command, or hand the prompt file to a fresh subagent with no MCP servers, then record it with fr mrr --record <output>. The seats are briefed on the next fr mrr.");
        return lines;
      }
    }
  }
  if (roles.includes("design") && captures.length && !purpose) lines.push("No purpose statement has been written on this branch; design runs without one.");
  if (model && !chosen) throw new Error("--model without --seats picks the purpose model, and no purpose step runs now; name the seat with --seats <seat>");
  if (flags.brr != null) lines.push("--brr was not used: only the purpose step reads a plan, and none ran.");

  // First-use writes, so it runs only where its command confines it. Checked
  // before any seat is briefed.
  if (roles.includes("first-use")) {
    const listed = config.seats["first-use"];
    const picked = model && listed.includes(model) ? model : listed[0];
    if (!config.models[picked].launch.includes("{sandbox}")) throw new Error(`first-use model ${picked} has no {sandbox} in its launch command; the first-use seat runs only in a sandbox`);
  }
  const ancestors = await ancestorHeads(target.repoRoot, target.head, target.baseHead);
  const intentCaptures = recentCaptures(captures);
  for (const role of roles) {
    const models = config.seats[role];
    if (model && !models.includes(model)) throw new Error(`${model} is not a ${role} model (valid: ${models.join(", ")}); add it to seats.${role} in ${configSource()} to use it`);
    const seated = seatStatus(entries, role, { target, ancestors });
    const pick = ({ id, text: findingText }) => ({ id, text: findingText });
    const fields = { ...(seated.open.length ? { prior: seated.open.map(pick) } : {}), ...(seated.accepted.length ? { accepted: seated.accepted.map(pick) } : {}) };
    const prompt = role === "first-use" ? (value, { sandbox }) => firstUsePrompt(project, value, sandbox) : reviewBrief(project, target, intentCaptures, purpose?.statement);
    lines.push(...await brief(project, target, { role, model: model || models[0], fields, prompt, sandboxed: role === "first-use" }));
    if (!model && models.length > 1) lines.push(`  other ${role} models, if this one cannot start: ${models.slice(1).join(", ")}`);
  }
  lines.push(roles.includes("first-use")
    ? "Run each launch command. A review seat's prompt file may instead go to a fresh subagent with no MCP servers, but run first-use only with its printed command: a subagent isn't contained. Then record each result: fr mrr --record <output> [--brief <id>]"
    : "Run each launch command, or hand its prompt file to a fresh subagent with no MCP servers. Then record each result: fr mrr --record <output> [--brief <id>]");
  return lines;
}

async function record(kind, flags) {
  const { project, state } = await context();
  const file = path.resolve(text(flags, "record", `Specify --record <reviewer output file>`));
  const raw = await readFile(file, "utf8");
  const entries = await store.log(project.id, state.branch);
  const recorded = new Set(entries.filter((entry) => entry.type === "review" || entry.type === "purpose").map((entry) => entry.briefId));
  // fr mrr --record takes both seat reviews and purpose statements.
  const kinds = kind === "mrr" ? ["mrr", "purpose"] : ["crr"];
  const briefs = entries.filter((entry) => entry.type === "brief" && kinds.includes(entry.kind));
  const wanted = optional(flags, "brief") || raw.match(/"briefId"\s*:\s*"([\w-]+)"/)?.[1] || null;
  let found;
  if (wanted) {
    found = briefs.find((entry) => entry.id === wanted);
    if (!found) throw new Error(`No ${kind} brief ${wanted} on ${state.branch}`);
  } else {
    // Without an id, the brief is the one open for this branch and HEAD, and
    // for CRR the tree staged now.
    const tree = kind === "crr" ? await stagedTree() : undefined;
    const open = briefs.filter((entry) => !recorded.has(entry.id) && entry.head === state.head && entry.tree === tree);
    const where = `${short(state.head)}${tree ? ` with staged tree ${short(tree)}` : ""}`;
    if (!open.length) throw new Error(`No unrecorded ${kind} brief for ${state.branch} at ${where}; pass --brief <id>`);
    if (open.length > 1) throw new Error(`Several ${kind.toUpperCase()} briefs are open at ${where} (${open.map((entry) => `${entry.role} ${entry.id}${entry.model ? ` ${entry.model}` : ""}`).join(", ")}); pass --brief <id>`);
    found = open[0];
  }
  // The model that ran: --model when the brief went to another model (say a
  // host subagent), else the brief's. Only a model listed for the seat fills it.
  const ran = optional(flags, "model") || found.model || null;
  const listed = found.kind === "purpose" ? loadConfig().purpose : found.kind === "mrr" ? loadConfig().seats[found.role] || [] : null;
  if (listed && !listed.includes(ran)) throw new Error(`${ran} is not a ${found.role} model (valid: ${listed.join(", ")}); only its listed models fill it`);
  const lines = found.kind === "purpose" ? await recordPurpose(project, state, found, raw, ran) : await recordReview(project, state, found, raw, ran);
  // Keep the raw output beside the brief, so a reviewer's file in /tmp can go.
  const kept = found.prompt.replace(/\.md$/, ".out");
  if (await realpath(file) !== await realpath(kept).catch(() => null)) await copyFile(file, kept);
  if (found.sandbox) await rm(found.sandbox, { recursive: true, force: true });
  return lines;
}

async function recordReview(project, state, found, raw, ran) {
  const parsed = parseEnvelope(raw);
  const review = validateReview({ ...normalizeReview(parsed, found), model: ran || (found.kind === "crr" ? parsed.model : null) }, found);
  const entry = await store.append(project.id, state.branch, review, (current) => {
    if (current.some((item) => item.type === "review" && item.briefId === found.id)) throw new Error(`Brief ${found.id} is already recorded`);
    if (found.kind === "mrr") assertSeatOpen(current, found.role, found.head);
    const before = findingLedger(current).length;
    const count = review.kind === "mrr" ? review.findings.length + review.unresolved.length : 0;
    return { findingIds: Array.from({ length: count }, (_, index) => `F${before + index + 1}`) };
  });
  return [`Recorded ${entry.role} ${entry.verdict} by ${entry.model || "unspecified"} for ${short(entry.tree || entry.head)}.${entry.findingIds.length ? ` Finding IDs: ${entry.findingIds.join(", ")}.` : ""}`];
}

// The statement is saved in the branch log. A changed one goes to the
// developer word for word; an unchanged one needs nothing from them.
async function recordPurpose(project, state, found, raw, ran) {
  const statement = parsePurpose(raw, found);
  let changed = false;
  await store.append(project.id, state.branch, { type: "purpose", briefId: found.id, model: ran, head: found.head, through: found.through }, (current) => {
    if (current.some((item) => item.type === "purpose" && item.briefId === found.id)) throw new Error(`Brief ${found.id} is already recorded`);
    const previous = latestPurpose(current)?.statement;
    if (statement == null && !previous) throw new Error("There is no purpose statement yet, so the purpose model must write one rather than return null");
    changed = statement != null && statement !== previous;
    return { statement: statement ?? previous, changed };
  });
  if (!changed) return ["The purpose statement is unchanged. Run fr mrr to brief the seats."];
  return [`Purpose statement for ${state.branch}, written by ${ran}:`, "", statement, "",
    "Show this to the developer exactly as written, with nothing added or summarised, and wait for their reply. Then run fr mrr again."];
}

async function mrrGate(project, state) {
  const target = await mrrTarget(project);
  const entries = await store.log(project.id, state.branch);
  const gate = evaluateMrr({ target, entries, ancestors: await ancestorHeads(target.repoRoot, target.head, target.baseHead), roles: loadConfig().panel });
  return { target, entries, gate };
}

// The purpose statement heads the MRR results.
function purposeLines(entries) {
  const purpose = latestPurpose(entries);
  return purpose ? [`Purpose (from the developer's messages, by ${purpose.model}):`, purpose.statement] : [];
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
    lines.push(`MRR: ${reasons.length ? "BLOCKED" : readyLabel(gate)}`, ...purposeLines(entries), ...reasons.map((reason) => `- ${reason}`), ...gate.notes.map((note) => `- ${note}`), ...evidence(gate));
  } catch (error) { lines.push(`MRR: unavailable: ${error.message}`); }
  return lines;
}

async function gate(action) {
  const { project, state } = await context();
  const { target, entries, gate: result } = await mrrGate(project, state);
  const reasons = [...result.reasons, ...openReasons({ checkout: state, target })];
  let pr = null;
  if (action === "bots") {
    try {
      pr = await pullRequest(project, state.branch);
      reasons.push(...botsReasons({ project, target, checkout: state, pr }).filter((reason) => !reasons.includes(reason)));
    } catch (error) {
      const hint = project.githubRepo ? "" : ` (project ${project.id} has no GitHub repository set; fr project update ${project.id} --github <owner/repo> sets it)`;
      reasons.push(`GitHub lookup failed${hint}: ${error.message.split("\n")[0]}`);
    }
  } else if (action !== "open") throw new Error("Use fr gate open or fr gate bots");
  else if (!entries.some((entry) => entry.type === "review" && entry.kind === "crr")) result.notes.push("no CRR recorded on this branch (this does not block)");
  const lines = [`${state.branch} ${action} gate at ${short(target.head)}: ${reasons.length ? "BLOCKED" : readyLabel(result)}`,
    ...(pr ? [`PR #${pr.number}: ${pr.isDraft ? "draft" : "ready for review"}`] : []), ...purposeLines(entries),
    ...reasons.map((reason) => `- ${reason}`), ...result.notes.map((note) => `- ${note}`), ...evidence(result)];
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
  return typeof payload === "object" && !Array.isArray(payload) ? payload : {};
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
          const reply = hostId === "claude" && typeof payload.transcript_path === "string" ? await replyTail(payload.transcript_path).catch(() => null) : null;
          await store.capture(match.id, { branch: await branchAt(dir), cwd: dir, message, ...(reply ? { replyTail: reply } : {}) });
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
  else if (command === "accept") {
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
    lines = [`Config: ${configSource()}`, `panel (runs by default): ${config.panel.join(", ")}`];
    const list = (ids) => ids.map((id, index) => `${id}${index === 0 ? " (default)" : ""}`).join(", ");
    for (const role of REVIEW_ROLES.filter((item) => config.seats[item])) lines.push(`${role}: ${list(config.seats[role])}`);
    if (config.purpose.length) lines.push(`purpose: ${list(config.purpose)}`);
    const unseated = Object.keys(config.models).filter((id) => !config.purpose.includes(id) && !Object.values(config.seats).some((ids) => ids.includes(id)));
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
    if (positional[0] === "prompt-submit" && HOSTS.some((host) => host.id === positional[1])) return promptSubmit(positional[1]);
    throw new Error(`Use fr hook session-start, or fr hook prompt-submit <${HOSTS.map((host) => host.id).join("|")}>`);
  } else throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error) => { console.error(`fr: ${error.message}`); process.exitCode = 1; });
