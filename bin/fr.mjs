#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { doctor, formatDoctor } from "../src/doctor.mjs";
import { normalizeReview, parseEnvelope } from "../src/envelope.mjs";
import { handleHostHook, installHostHooks } from "../src/host-hooks.mjs";
import {
  backupLegacyV2StateRoot,
  cleanupLegacyPreCommitHooks,
  detectInstalledHosts,
  ensureZshenvPath,
  linkSkills,
  removeLegacyHostRules,
  removeLegacyOnboardingFiles
} from "../src/install.mjs";
import { claudeInvokeCommand, codexInvokeCommand, HOST_LAUNCHERS } from "../src/machines.mjs";
import {
  assertCrrTreeOpen,
  assertSeatOpen,
  botsReasons,
  CRR_ROLE,
  evaluateCrrGate,
  evaluateMrrGate,
  findingLedger,
  fitsSeat,
  identityKey,
  openReasons,
  readyLabel,
  REVIEW_ROLES,
  seatingFor,
  validateReview
} from "../src/policy.mjs";
import { buildUserContract } from "../src/prompts.mjs";
import {
  ancestorHeads,
  checkout,
  crrTarget,
  diffInventory,
  mrrTarget,
  projectForCheckout,
  pullRequest,
  readMergeRules
} from "../src/repository.mjs";
import { buildReviewPrompt, crrModelCandidates, executeRoleReview, inspectCommandFor, seatModelCandidates } from "../src/runner.mjs";
import { configSource, normalizeId, seatConfig, seatFor } from "../src/seats.mjs";
import { startServer } from "../src/server.mjs";
import { createStore, defaultStateRoot, describePlans, describeTodos, destinationTarget, plansFor, todosFor } from "../src/store.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const store = createStore();

const STATUS_REMINDER = "The user's word always rules. Reviews never require permission. Do not auto-open a pull request, and never merge unless the user explicitly asks. After fr gate open is READY, you may open one or leave that to the user (if the user explicitly says to skip Field Report, open a normal PR). Do not commission MRR because HEAD moved; earlier seat reviews carry forward, and the user asks for final MRR. Product and domain questions go to the user; do not infer them from schema or code.";

function frLauncherPath(home = process.env.FIELD_REPORT_HOME || os.homedir()) {
  if (process.env.FIELD_REPORT_FR_BIN) return process.env.FIELD_REPORT_FR_BIN;
  return path.join(home, ".local", "bin", "fr");
}

function usage() {
  return `Field Report control loop

fr version
fr ui [--port <n>]
fr init [--host-hooks]
fr doctor
fr seats
fr project add <id> --label <label> --repo <path> [--github owner/repo] [--base main] [--todos github|linear|notion|ref] [--todos-reference <text>|--clear-todos-reference] [--plans repo|linear|notion|ref] [--plans-reference <text>|--clear-plans-reference]
fr project update <id> [--label <label>] [--repo <path>] [--github owner/repo] [--base main] [--todos github|linear|notion|ref] [--todos-reference <text>|--clear-todos-reference] [--plans repo|linear|notion|ref] [--plans-reference <text>|--clear-plans-reference]
fr project list
fr project remove <id> [--with-reviews]
fr identity --role coordinator|owner
fr crr [--model <id>] [--brief] [--record <file> --brief-id <uuid> [--reviewer <id>]]
fr mrr [--seat correctness|design|intent] [--all] [--model <id>] [--notes <text>] [--brr <file>] [--session <id>] [--brief] [--record <file> --brief-id <uuid> [--reviewer <id>]]
fr decide "<exact user quote>"
fr accept <F-id> --reason <text> --actor <who>
fr status
fr gate crr
fr gate open
fr gate bots
fr machines invoke codex|claude --prompt-file <path> [--cwd <path>] [--kind review|work] [--base <sha>] [--head <sha>] [--model <id>]
fr workflow [shared|coordinator|owner|workstream|reviewer]

Reviews are keyed automatically by repository + branch + commit/tree SHA.
The user's word always rules. Field Report never auto-opens or merges pull requests.`;
}

function parse(values) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const name = value.slice(2);
    const next = values[index + 1];
    if (!next || next.startsWith("--")) flags[name] = true;
    else { flags[name] = next; index += 1; }
  }
  return { positional, flags };
}

function requireValue(value, message) {
  if (!value || value === true) throw new Error(message);
  return value;
}

function destinationFlags(flags, name) {
  for (const flag of [name, `${name}-reference`]) if (flags[flag] === true) throw new Error(`Specify --${flag} <value>`);
  const clear = flags[`clear-${name}-reference`];
  if (clear != null && clear !== true) throw new Error(`--clear-${name}-reference takes no value`);
  if (flags[name] == null && flags[`${name}-reference`] == null && !clear) return null;
  return { service: flags[name], reference: flags[`${name}-reference`], clearReference: Boolean(clear) };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function requireActiveProject() {
  const matched = await projectForCheckout(await store.projects(), process.cwd());
  if (!matched) throw new Error("No Field Report project matches this checkout (register with 'fr project add <id> --label <label> --repo <path>')");
  return matched;
}

function formatScoreRow(review, currentHead = null) {
  const sha = (review.tree || review.head || "").slice(0, 12);
  const carried = currentHead && review.head && review.head !== currentHead && review.kind === "mrr" ? " (carried)" : "";
  return `  ${review.role} [${review.model}]: ${review.verdict} @ ${sha}${carried} — readiness ${review.scores.mergeReadiness}% · risk ${review.scores.structuralRisk}% · quality ${review.scores.implementationQuality}% · evidence ${review.scores.evidenceConfidence}% · outcome ${review.scores.outcomeConfidence}%`;
}

async function evaluateBranchMrr(project, target) {
  const [reviews, dispositions, decisions] = await Promise.all([
    store.reviews(project.id, target.branch),
    store.dispositions(project.id, target.branch),
    store.decisions(project.id, target.branch)
  ]);
  const ancestors = await ancestorHeads(target.repoRoot, reviews.map((r) => r.head), target.head, target.baseHead);
  const gate = evaluateMrrGate({ target, reviews, dispositions, ancestors });
  return { reviews, dispositions, decisions, ancestors, gate };
}

const REVIEW_EXECUTION = Object.freeze({ conversationInheritance: "none", mcp: "none" });

function briefMetadata(seated, target, inventory) {
  const launch = seated.role === CRR_ROLE
    ? `Launch a fresh ${seated.model} subagent with conversationInheritance=none and no MCP servers. Prefer a local model; use cloud only if local cannot produce an envelope. Do not pass the owner conversation.`
    : `Launch a fresh native ${seated.model} subagent with conversationInheritance=none and no MCP servers; do not pass the owner conversation.`;
  return {
    execution: { ...REVIEW_EXECUTION, intended: seated.intended, model: seated.model, route: "native", launch },
    inspection: {
      command: inspectCommandFor(target),
      files: inventory.files,
      additions: inventory.additions,
      deletions: inventory.deletions
    }
  };
}

function evidenceLines(gate, currentHead = null) {
  const rows = [];
  for (const role of REVIEW_ROLES) {
    const review = gate.lanes?.[role];
    if (!review) continue;
    rows.push(`${formatScoreRow(review, currentHead)} by ${review.reviewerId}`);
    if (review.necessity) {
      rows.push(`    Signals: necessity ${review.necessity} · scope drift ${review.scopeDrift} · contract integrity ${review.contractIntegrity} · evidence quality ${review.evidenceQuality}`);
      rows.push(`    Simpler path: ${review.simplerPath}`);
    }
    rows.push(`    Summary: ${review.summary}`);
    if (review.findings?.length) rows.push(`    Findings: ${review.findings.join(" | ")}`);
    if (review.unresolved?.length) rows.push(`    Unresolved: ${review.unresolved.join(" | ")}`);
  }
  return rows;
}

function printGateSummary(project, target, gate, extraReasons = [], { openNotice = false } = {}) {
  const reasons = [...gate.reasons, ...extraReasons];
  const ready = reasons.length === 0;
  const header = ready ? readyLabel(gate) : "BLOCKED";
  const lines = [`${project.id}/${target.branch} @ ${target.head.slice(0, 12)}: ${header}`];
  if (openNotice) lines.push("Field Report does not open the pull request.");
  for (const reason of reasons) lines.push(`- ${reason}`);
  for (const note of gate.notes || []) lines.push(`- ${note}`);
  if (gate.questions?.length) {
    lines.push("Questions for the user (ask the user before acting on unsettled product choices; quote their verbatim answer with 'fr decide'):");
    for (const item of gate.questions) lines.push(`  ? [${item.role}] ${item.question}`);
  }
  lines.push(...evidenceLines(gate, target.head));
  return { ready, text: lines.join("\n") };
}

async function main() {
  const { positional, flags } = parse(process.argv.slice(2));
  const [command, subcommand, third] = positional;

  if (!command || flags.help || flags.h || command === "help" || command === "-h") {
    console.log(usage());
    return;
  }

  // Passive host hook entrypoint — ALWAYS exits 0 (R2).
  if (command === "_hook") {
    const raw = await readStdin().catch(() => "");
    const hookHost = typeof flags.host === "string" && flags.host.trim() ? flags.host.trim() : null;
    try {
      const res = await handleHostHook(subcommand, raw, { store, host: hookHost });
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
    } catch {
      process.stdout.write("{}\n");
    }
    process.exitCode = 0;
    return;
  }

  if (command === "version") {
    const { version } = JSON.parse(await readFile(path.join(runtimeRoot, "package.json"), "utf8"));
    let revision = "unavailable (runtime has no Git revision)";
    try { revision = (await exec("git", ["rev-parse", "HEAD"], { cwd: runtimeRoot, timeout: 10_000 })).stdout.trim() || revision; }
    catch {}
    process.stdout.write(`Field Report ${version}\nRuntime source: ${runtimeRoot}\nGit revision: ${revision}\n`);
    return;
  }

  if (command === "ui") {
    const port = flags.port == null ? undefined : Number(flags.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Specify --port <1-65535>");
    startServer(port);
    return;
  }

  if (command === "init") {
    const stateTarget = defaultStateRoot();
    const v2Backup = await backupLegacyV2StateRoot(stateTarget);
    const root = await store.init();
    const lines = [];
    if (v2Backup.moved) {
      lines.push(`NOTICE: Moved legacy v2 workstream state aside: ${v2Backup.from} -> ${v2Backup.to}`);
      if (v2Backup.copiedProjects.length) {
        lines.push(`NOTICE: Preserved ${v2Backup.copiedProjects.length} registered project(s) into ${root}: ${v2Backup.copiedProjects.join(", ")}`);
      }
      for (const skipped of v2Backup.skippedProjects) {
        lines.push(`NOTICE: Skipped v2 project ${skipped.id} (${skipped.reason})`);
      }
    }
    lines.push(`Initialized Field Report state at ${root}`);

    const home = process.env.FIELD_REPORT_HOME || os.homedir();
    const frBin = frLauncherPath(home);
    const customStateOnly = Boolean(process.env.FIELD_REPORT_STATE_ROOT && !flags["host-hooks"] && !process.env.FIELD_REPORT_HOME);
    if (!customStateOnly) {
      const installedHosts = await detectInstalledHosts(home);
      const hooks = await installHostHooks({ frBin, repoRoot: runtimeRoot, home, installedHosts });
      await linkSkills(runtimeRoot, home, { hosts: installedHosts });
      const ruleCleanups = await removeLegacyHostRules(home);
      const removedOnboarding = await removeLegacyOnboardingFiles(home);
      const hookCleanups = await cleanupLegacyPreCommitHooks(await store.projects());
      const zshenvRes = await ensureZshenvPath(home);
      if (zshenvRes.modified) {
        for (const item of zshenvRes.addedLines) {
          lines.push(`MODIFIED ${zshenvRes.file}:${item.lineNumber}: ${item.text}`);
        }
      }
      for (const cleanup of ruleCleanups) {
        for (const snippet of cleanup.lines) {
          lines.push(`MODIFIED ${cleanup.file} (${cleanup.action}): ${snippet.replace(/\s+/g, " ")}`);
        }
      }
      for (const staleFile of removedOnboarding) {
        lines.push(`MODIFIED ${staleFile}: removed stale legacy file`);
      }
      for (const item of hookCleanups) {
        lines.push(`MODIFIED ${item.hook} (${item.projectId}): ${item.action}`);
      }
      const skippedNote = hooks.skipped.length ? ` (skipped absent hosts: ${hooks.skipped.join(", ")})` : "";
      lines.push(`Host hooks configured${skippedNote}: ${hooks.modified.join(", ") || "none"}`);
    }
    console.log(lines.join("\n"));
    return;
  }

  if (command === "doctor") {
    const home = process.env.FIELD_REPORT_HOME || os.homedir();
    const results = await doctor({ runtimeRoot, stateRoot: path.resolve(defaultStateRoot()), home, loadConfig: seatConfig });
    console.log(formatDoctor(results));
    if (results.some((item) => item.level === "fail")) process.exitCode = 1;
    return;
  }

  if (command === "seats") {
    const config = seatConfig();
    const lines = [`Config: ${configSource()}`];
    for (const [role, seat] of Object.entries(config.seats)) {
      lines.push(`${role}:`);
      seat.models.forEach((model, index) => {
        lines.push(`  ${index === 0 ? "default" : "also valid"}: ${model.id} via ${model.launch}${model.cliModel !== model.id ? ` (${model.cliModel})` : ""}`);
      });
    }
    lines.push("A seat accepts only the models listed for it; the first is the default. Edit the config file to change them; no code change is needed.");
    console.log(lines.join("\n"));
    return;
  }

  if (command === "project" && subcommand === "add") {
    const projectId = requireValue(third, "Specify project <id>");
    const label = requireValue(flags.label, "Specify --label <label>");
    const repoPath = requireValue(flags.repo, "Specify --repo <path>");
    const project = await store.saveProject({
      id: projectId,
      label,
      repoPath,
      githubRepo: flags.github === true ? null : flags.github,
      baseBranch: flags.base === true ? null : flags.base,
      todos: destinationFlags(flags, "todos"),
      plans: destinationFlags(flags, "plans")
    });
    console.log(JSON.stringify(project, null, 2));
    return;
  }

  if (command === "project" && subcommand === "update") {
    const projectId = requireValue(third, "Specify project <id>");
    const project = await store.updateProject(projectId, {
      label: flags.label === true ? undefined : flags.label,
      repoPath: flags.repo === true ? undefined : flags.repo,
      githubRepo: flags.github === true ? undefined : flags.github,
      baseBranch: flags.base === true ? undefined : flags.base,
      todos: destinationFlags(flags, "todos"),
      plans: destinationFlags(flags, "plans")
    });
    console.log(JSON.stringify(project, null, 2));
    return;
  }

  if (command === "project" && subcommand === "list") {
    for (const item of await store.projects()) {
      console.log(`${item.id}\t${item.baseBranch}\t${item.repoPath}\t${item.githubRepo || "-"}\ttodos:${destinationTarget(todosFor(item))}\tplans:${destinationTarget(plansFor(item))}`);
    }
    return;
  }

  if (command === "project" && subcommand === "remove") {
    const projectId = requireValue(third, "Specify project <id>");
    const removed = await store.removeProject(projectId, { withReviews: flags["with-reviews"] === true });
    const details = [];
    if (removed.branches.length) details.push(`${removed.branches.length} reviewed branch record(s): ${removed.branches.join(", ")}`);
    if (removed.promptSessions > 0) details.push(`${removed.promptSessions} captured prompt session(s)`);
    console.log(`Removed project ${removed.project}${details.length ? ` and ${details.join(" and ")}` : ""}.`);
    return;
  }

  if (command === "identity") {
    const role = requireValue(flags.role, "Specify --role coordinator|owner");
    const project = await requireActiveProject();
    const identity = identityKey(project.id, role);
    console.log(JSON.stringify({
      project: project.id,
      role,
      ...identity,
      todos: describeTodos(todosFor(project), project),
      plans: describePlans(plansFor(project)),
      instruction: "Use key as this session's title where the host lets you set one, so the user can find it; if another open session already has that title, use fallback. It is a label only; nothing looks sessions up by it. Do not ask the user to name you. Reviewers do not take a title."
    }, null, 2));
    return;
  }

  if (command === "decide") {
    const text = requireValue(positional.slice(1).join(" ").trim(), "Usage: fr decide \"<exact user quote>\"");
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    if (state.branch === "HEAD") {
      throw new Error("Run 'fr decide' on a named branch (checkout is in detached HEAD state)");
    }
    const { count } = await store.addDecision(project.id, state.branch, { text });
    console.log(`Recorded decision ${count} on ${project.id}/${state.branch} (agent-recorded via fr decide).`);
    return;
  }

  if (command === "crr") {
    const project = await requireActiveProject();
    const target = await crrTarget(project, process.cwd());

    if (flags.record) {
      const file = requireValue(flags.record, "Specify --record <review.json>");
      const briefId = requireValue(flags["brief-id"], "Specify --brief-id <uuid>");
      const explicitReviewerId = flags.reviewer ? requireValue(flags.reviewer, "Specify --reviewer <id>") : null;
      const savedBriefs = await store.briefs(project.id, target.branch);
      const brief = savedBriefs.find((item) => item.id === briefId && item.kind === "crr");
      if (!brief) throw new Error(`Unknown CRR brief ID ${briefId} on ${project.id}/${target.branch}`);
      const rawText = await readFile(file, "utf8");
      const parsed = parseEnvelope(rawText);
      const normalized = normalizeReview(parsed, brief, `native:${brief.model}:${brief.id.slice(0, 8)}`, { explicitReviewerId });
      const validated = validateReview(normalized, brief);
      await store.addReview(project.id, target.branch, { ...validated, rawSource: rawText }, {
        beforeAppend: (prior) => assertCrrTreeOpen(prior, brief)
      });
      console.log(`CRR (${validated.model}): ${validated.verdict}`);
      console.log(formatScoreRow(validated));
      console.log(`  Summary: ${validated.summary}`);
      for (const finding of validated.findings) console.log(`  - ${finding}`);
      if (validated.verdict !== "GO") process.exitCode = 1;
      return;
    }

    const [existingReviews, decisions, inventory, mergeRules] = await Promise.all([
      store.reviews(project.id, target.branch),
      store.decisions(project.id, target.branch),
      diffInventory(target),
      readMergeRules(target.repoRoot)
    ]);
    assertCrrTreeOpen(existingReviews, target);

    if (target.hasUntracked) {
      console.error("WARN Note: untracked files exist and were not staged; run 'git add' if you intend to commit them.");
    }

    const requestedModel = flags.model === true ? null : flags.model;

    if (flags.brief) {
      const seated = seatingFor(CRR_ROLE, requestedModel, "native");
      const brief = await store.addBrief(project.id, target.branch, {
        id: randomUUID(),
        kind: "crr",
        role: CRR_ROLE,
        branch: target.branch,
        head: target.head,
        baseHead: target.baseHead,
        tree: target.tree,
        model: seated.model,
        route: "native"
      });
      const prompt = buildReviewPrompt({ brief, target, inventory, mergeRules, decisions });
      console.log(JSON.stringify({ brief, ...briefMetadata(seated, target, inventory), prompt }, null, 2));
      return;
    }

    const candidates = crrModelCandidates(requestedModel);
    const { review } = await executeRoleReview({
      kind: "crr",
      role: CRR_ROLE,
      target,
      inventory,
      candidates,
      mergeRules,
      decisions,
      onWarn: (msg) => console.error(`WARN ${msg}`)
    });
    await store.addReview(project.id, target.branch, review, {
      beforeAppend: (prior) => assertCrrTreeOpen(prior, target)
    });
    console.log(`CRR (${review.model}): ${review.verdict}`);
    console.log(formatScoreRow(review));
    console.log(`  Summary: ${review.summary}`);
    for (const finding of review.findings) console.log(`  - ${finding}`);
    if (review.verdict !== "GO") process.exitCode = 1;
    return;
  }

  if (command === "mrr") {
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    const target = await mrrTarget(project, process.cwd());

    if (flags.record) {
      const file = requireValue(flags.record, "Specify --record <review.json>");
      const briefId = requireValue(flags["brief-id"], "Specify --brief-id <uuid>");
      const explicitReviewerId = flags.reviewer ? requireValue(flags.reviewer, "Specify --reviewer <id>") : null;
      const savedBriefs = await store.briefs(project.id, target.branch);
      const brief = savedBriefs.find((item) => item.id === briefId && item.kind === "mrr");
      if (!brief) throw new Error(`Unknown MRR brief ID ${briefId} on ${project.id}/${target.branch}`);
      if (!fitsSeat(brief.model, brief) && !seatFor(brief.role).models.some((m) => m.id === normalizeId(brief.model))) {
        throw new Error(`Seat ${brief.role} model ${brief.model} is not configured in ${configSource()}`);
      }
      const rawText = await readFile(file, "utf8");
      const parsed = parseEnvelope(rawText);
      const normalized = normalizeReview(parsed, brief, `native:${brief.model}:${brief.id.slice(0, 8)}`, { explicitReviewerId });
      const validated = validateReview(normalized, brief);
      await store.addReview(project.id, target.branch, { ...validated, rawSource: rawText }, {
        beforeAppend: (prior) => assertSeatOpen(prior, { role: brief.role, target: brief })
      });
      const afterState = await checkout(process.cwd());
      const current = await evaluateBranchMrr(project, target);
      const summary = printGateSummary(project, target, current.gate, openReasons({ checkout: afterState, target }));
      console.log(summary.text);
      if (!summary.ready) process.exitCode = 1;
      return;
    }

    if (state.dirty) {
      throw new Error("Working tree has uncommitted changes; commit or stash before running MRR");
    }

    const requestedSeat = flags.seat === true ? null : flags.seat;
    if (requestedSeat && !REVIEW_ROLES.includes(requestedSeat)) {
      throw new Error(`Unknown seat '${requestedSeat}'; seats are ${REVIEW_ROLES.join(", ")}`);
    }

    const [inventory, mergeRules, existing] = await Promise.all([
      diffInventory(target),
      readMergeRules(target.repoRoot),
      evaluateBranchMrr(project, target)
    ]);

    const ownerNotes = flags.notes && flags.notes !== true ? String(flags.notes).trim() : null;

    // R13 & L5: Prompt/session lookup runs ONLY when the intent seat is briefed or
    // executed, and plan docs are included ONLY when --brr <file> is explicitly passed.
    const loadIntentContext = async () => {
      let brr = null;
      if (flags.brr != null) {
        const brrArg = requireValue(flags.brr, "Specify --brr <file>");
        const brrPath = path.resolve(brrArg);
        const brrText = await readFile(brrPath, "utf8");
        const realBrr = await realpath(brrPath).catch(() => brrPath);
        const realRoot = await realpath(target.repoRoot).catch(() => target.repoRoot);
        const rel = path.relative(realRoot, realBrr);
        const labelSource = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.replaceAll(path.sep, "/") : brrArg;
        brr = { source: labelSource, text: brrText };
      }
      const userContract = await buildUserContract({
        store,
        project,
        sessionId: flags.session === true ? null : flags.session,
        brr,
        decisions: existing.decisions
      });
      return { userContract };
    };

    if (flags.brief) {
      const role = requireValue(requestedSeat, "Specify --seat <correctness|design|intent> with --brief");
      assertSeatOpen(existing.reviews, { role, target });
      const chosenModel = flags.model && flags.model !== true ? flags.model : null;
      const seated = seatingFor(role, chosenModel, "native");
      const priorFindings = existing.gate.seats?.[role]?.open || [];
      const intentCtx = role === "intent" ? await loadIntentContext() : { userContract: null };
      const brief = await store.addBrief(project.id, target.branch, {
        id: randomUUID(),
        kind: "mrr",
        role,
        branch: target.branch,
        head: target.head,
        baseHead: target.baseHead,
        model: seated.model,
        seatModels: seated.seatModels,
        route: "native"
      });
      const prompt = buildReviewPrompt({
        brief,
        target,
        inventory,
        mergeRules,
        priorFindings,
        decisions: existing.decisions,
        userContract: intentCtx.userContract,
        ownerNotes
      });
      console.log(JSON.stringify({ brief, ...briefMetadata(seated, target, inventory), prompt }, null, 2));
      return;
    }

    let rolesToRun;
    if (requestedSeat) {
      assertSeatOpen(existing.reviews, { role: requestedSeat, target });
      rolesToRun = [requestedSeat];
    } else if (flags.all) {
      rolesToRun = REVIEW_ROLES.filter((role) => !existing.reviews.some((r) => r.kind === "mrr" && r.role === role && r.head === target.head));
    } else {
      rolesToRun = REVIEW_ROLES.filter((role) => existing.gate.seats[role].state !== "satisfied" && !existing.reviews.some((r) => r.kind === "mrr" && r.role === role && r.head === target.head));
      if (!rolesToRun.length && !existing.gate.ready) {
        const blockedRole = REVIEW_ROLES.find((role) => existing.gate.seats[role].state === "blocked");
        if (blockedRole) assertSeatOpen(existing.reviews, { role: blockedRole, target });
      }
    }

    const failures = [];
    if (rolesToRun.length) {
      const requestedModel = flags.model === true ? null : flags.model;
      if (requestedModel && rolesToRun.length > 1) {
        throw new Error("Specify --seat <role> when passing --model <id>");
      }

      const intentCtx = rolesToRun.includes("intent") ? await loadIntentContext() : { userContract: null };

      const outcomes = await Promise.allSettled(rolesToRun.map(async (role) => {
        const candidates = seatModelCandidates(role, requestedModel);
        const seatModels = seatFor(role).models.map((m) => m.id);
        const priorFindings = existing.gate.seats?.[role]?.open || [];
        return executeRoleReview({
          kind: "mrr",
          role,
          target,
          inventory,
          candidates,
          seatModels,
          mergeRules,
          priorFindings,
          decisions: existing.decisions,
          userContract: role === "intent" ? intentCtx.userContract : null,
          ownerNotes,
          onWarn: (msg) => console.error(`WARN ${msg}`)
        });
      }));

      for (let i = 0; i < rolesToRun.length; i += 1) {
        const outcome = outcomes[i];
        if (outcome.status === "rejected") {
          failures.push(outcome.reason?.message || String(outcome.reason));
          continue;
        }
        const { review } = outcome.value;
        await store.addReview(project.id, target.branch, review, {
          beforeAppend: (prior) => assertSeatOpen(prior, { role: review.role, target })
        });
      }
    }

    const afterState = await checkout(process.cwd());
    const updated = await evaluateBranchMrr(project, target);
    if (failures.length) {
      throw new Error(failures.join("\n"));
    }
    const summary = printGateSummary(project, target, updated.gate, openReasons({ checkout: afterState, target }));
    console.log(summary.text);
    if (!summary.ready) process.exitCode = 1;
    return;
  }

  if (command === "accept") {
    const findingId = requireValue(subcommand, "Usage: fr accept <F-id> --reason <text> --actor <who>").toUpperCase();
    const reason = requireValue(flags.reason, "Specify --reason <the user's explicit acceptance reason>");
    const actor = requireValue(flags.actor, "Specify --actor <who accepted the finding>");
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    if (state.branch === "HEAD" || state.branch === (project.baseBranch || "main")) {
      throw new Error(`Run 'fr accept' on the feature branch (currently on ${state.branch})`);
    }
    const reviews = await store.reviews(project.id, state.branch);
    const ledger = findingLedger(reviews);
    const validFindingIds = new Set(ledger.map((item) => item.id));
    const finding = ledger.find((item) => item.id === findingId);
    const disposition = await store.addDisposition(project.id, state.branch, { findingId, reason, actor }, { validFindingIds });
    console.log(`Recorded acceptance of ${disposition.findingId} (${finding?.role || "mrr"}) by ${disposition.actor}. Record it only when the user explicitly accepted the finding.`);

    const target = await mrrTarget(project, process.cwd());
    const updated = await evaluateBranchMrr(project, target);
    console.log(printGateSummary(project, target, updated.gate, openReasons({ checkout: state, target })).text);
    return;
  }

  if (command === "status") {
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    console.log(`Project: ${project.id} (${project.label}) · base: ${project.baseBranch || "main"}`);
    console.log(`Branch: ${state.branch} @ ${state.head.slice(0, 12)}${state.dirty ? " (dirty)" : ""}`);
    console.log(`Todos: ${describeTodos(todosFor(project), project)}`);
    console.log(`Plans: ${describePlans(plansFor(project))}`);

    let branchReviews = [];
    if (state.branch !== "HEAD") {
      const [branchDecisions, loadedReviews] = await Promise.all([
        store.decisions(project.id, state.branch),
        store.reviews(project.id, state.branch)
      ]);
      branchReviews = loadedReviews;
      if (branchDecisions.length) {
        console.log(`Decisions (fr decide): ${branchDecisions.map((d) => d.text).join(" | ")}`);
      }
      const crrReviews = branchReviews.filter((r) => r.kind === "crr");
      if (crrReviews.length) {
        const latestCrr = crrReviews[crrReviews.length - 1];
        console.log(`CRR:${formatScoreRow(latestCrr).slice(1)}`);
        for (const finding of latestCrr.findings || []) console.log(`  - ${finding}`);
      }
    }

    if (state.branch === "HEAD" || state.branch === (project.baseBranch || "main")) {
      console.log(`MRR: on ${state.branch} (switch to a feature branch to run MRR)`);
      console.log(STATUS_REMINDER);
      return;
    }
    if (!branchReviews.some((r) => r.kind === "mrr")) {
      console.log("MRR: no MRR");
      console.log(STATUS_REMINDER);
      return;
    }
    let target;
    try {
      target = await mrrTarget(project, process.cwd());
    } catch (error) {
      console.log(`MRR: ${error.message}`);
      console.log(STATUS_REMINDER);
      return;
    }

    const { gate } = await evaluateBranchMrr(project, target);
    console.log(printGateSummary(project, target, gate, openReasons({ checkout: state, target })).text);
    console.log(STATUS_REMINDER);
    return;
  }

  if (command === "gate" && subcommand === "crr") {
    const project = await requireActiveProject();
    const target = await crrTarget(project, process.cwd());
    const reviews = await store.reviews(project.id, target.branch);
    const gate = evaluateCrrGate({ target, reviews });
    const lines = [`${project.id}/${target.branch} crr gate @ ${target.tree.slice(0, 12)}: ${gate.ready ? "READY" : "BLOCKED"}`];
    for (const reason of gate.reasons) lines.push(`- ${reason}`);
    if (gate.review) {
      lines.push(formatScoreRow(gate.review));
      lines.push(`    Summary: ${gate.review.summary}`);
    }
    console.log(lines.join("\n"));
    if (!gate.ready) process.exitCode = 1;
    return;
  }

  if (command === "gate" && subcommand === "open") {
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    const target = await mrrTarget(project, process.cwd());
    const { gate } = await evaluateBranchMrr(project, target);
    const summary = printGateSummary(project, target, gate, openReasons({ checkout: state, target }), { openNotice: true });
    console.log(summary.text);
    if (!summary.ready) process.exitCode = 1;
    return;
  }

  if (command === "gate" && subcommand === "bots") {
    const project = await requireActiveProject();
    const state = await checkout(process.cwd());
    const target = await mrrTarget(project, process.cwd());
    const { gate } = await evaluateBranchMrr(project, target);

    let pr = null;
    let githubError = null;
    try { pr = await pullRequest(project, target.branch, process.cwd()); }
    catch (error) { githubError = error.message; }

    const ciReasons = githubError
      ? [`GitHub lookup failed: ${githubError}`]
      : botsReasons({ project, target, checkout: state, pr });
    const allReasons = [...gate.reasons, ...ciReasons];
    const ready = allReasons.length === 0;
    const prLine = pr ? `PR #${pr.number}: ${pr.isDraft ? "draft" : "ready"}` : githubError ? `GitHub lookup failed: ${githubError}` : "No pull request";
    const lines = [
      `${project.id}/${target.branch} bots gate @ ${target.head.slice(0, 12)}: ${ready ? readyLabel(gate) : "BLOCKED"}`,
      prLine,
      ...allReasons.map((reason) => `- ${reason}`),
      ...(gate.notes || []).map((note) => `- ${note}`),
      ...evidenceLines(gate, target.head)
    ];
    console.log(lines.join("\n"));
    if (!ready) process.exitCode = 1;
    return;
  }

  if (command === "machines") {
    const cwd = flags.cwd ? path.resolve(flags.cwd) : process.cwd();
    if (subcommand === "status" || subcommand === "worker") {
      throw new Error("Field Report does not probe host accessibility or start My Machines workers. Start a worker for this checkout with Cursor's agent CLI. Print a host codex or claude command with fr machines invoke.");
    }
    if (subcommand === "invoke") {
      const launcher = requireValue(third, "Specify codex or claude");
      const promptFile = path.resolve(requireValue(flags["prompt-file"], "Specify --prompt-file"));
      const model = flags.model === true ? null : flags.model;
      if (launcher === "codex") {
        process.stdout.write(`${codexInvokeCommand({ promptFile, cwd, kind: flags.kind || "review", model })}\n`);
        return;
      }
      if (launcher === "claude") {
        process.stdout.write(`${claudeInvokeCommand({ promptFile, cwd, baseSha: requireValue(flags.base, "Specify --base <sha>"), headSha: requireValue(flags.head, "Specify --head <sha>"), model })}\n`);
        return;
      }
      throw new Error(`Invoke launcher must be ${HOST_LAUNCHERS.join(" or ")}`);
    }
    throw new Error(`Use fr machines invoke ${HOST_LAUNCHERS.join("|")} --prompt-file <path>`);
  }

  if (command === "workflow") {
    const role = subcommand || "shared";
    const markdown = await readFile(path.join(runtimeRoot, "docs", "fr-workflow.md"), "utf8");
    if (role === "shared") {
      process.stdout.write(markdown);
      return;
    }
    const heading = { coordinator: "Repository coordinator", workstream: "Branch owner", owner: "Branch owner", reviewer: "Reviewer" }[role];
    if (!heading) throw new Error("Workflow role must be shared, coordinator, owner, workstream, or reviewer");
    const sections = markdown.split(/^## /m).slice(1).map((part) => ({
      title: part.slice(0, part.indexOf("\n")).trim(),
      body: part.slice(part.indexOf("\n") + 1).trim()
    }));
    process.stdout.write(`${sections.filter((section) => ["Shared contract", heading].includes(section.title)).map((section) => `## ${section.title}\n\n${section.body}`).join("\n\n")}\n`);
    return;
  }

  throw new Error(`Unknown command: ${positional.join(" ")}\n\n${usage()}`);
}

main().catch((error) => {
  console.error(`fr: ${error.message}`);
  process.exitCode = 1;
});
