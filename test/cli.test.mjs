import "./support/seats.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { EXAMPLE_SEATS } from "./support/seats.mjs";

const exec = promisify(execFile);
const cli = path.resolve("bin/fr.mjs");

async function makeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const origin = path.join(root, "origin.git");
  const state = path.join(root, "state");
  const cfgPath = path.join(root, "config.json");
  await writeFile(cfgPath, await readFile(EXAMPLE_SEATS, "utf8"));

  await exec("git", ["init", "-b", "main", repo]);
  await exec("git", ["config", "user.email", "fr-test@example.invalid"], { cwd: repo });
  await exec("git", ["config", "user.name", "Field Report Test"], { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "initial\n");
  await exec("git", ["add", "README.md"], { cwd: repo });
  await exec("git", ["commit", "-m", "initial"], { cwd: repo });
  await exec("git", ["clone", "--bare", repo, origin]);
  await exec("git", ["remote", "add", "origin", origin], { cwd: repo });
  await exec("git", ["fetch", "origin"], { cwd: repo });

  const env = {
    ...process.env,
    ZDOTDIR: root,
    FIELD_REPORT_STATE_ROOT: state,
    FIELD_REPORT_CONFIG: cfgPath
  };
  for (const key of ["FR_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CURSOR_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID"]) {
    delete env[key];
  }

  const run = async (args, cwd = repo, extraEnv = {}) => (await exec(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extraEnv } })).stdout;
  await run(["project", "add", "sample", "--label", "Sample", "--repo", repo, "--github", "owner/sample"]);
  return { root, repo, origin, state, cfgPath, run, env };
}

function makeEnvelope(verdict = "GO", extras = {}) {
  return {
    reviewComplete: true,
    independent: true,
    verdict,
    findings: verdict === "NO_GO" ? (extras.findings || ["Defect"]) : [],
    unresolved: [],
    ...(extras.questions ? { questions: extras.questions } : {}),
    summary: extras.summary || "Reviewed diff.",
    scores: { mergeReadiness: verdict === "GO" ? 90 : 40, structuralRisk: verdict === "GO" ? 10 : 60, implementationQuality: 85, evidenceConfidence: 90, outcomeConfidence: 88 },
    scoreRationale: { mergeReadiness: "r", structuralRisk: "r", implementationQuality: "r", evidenceConfidence: "r", outcomeConfidence: "r" },
    ...(extras.mrr !== false ? {
      necessity: "necessary",
      simplerPath: "None.",
      scopeDrift: "none",
      contractIntegrity: verdict === "GO" ? "sound" : "mixed",
      evidenceQuality: "strong"
    } : {})
  };
}

test("version, identity, workflow, and R11 (--next dropped) work cleanly", async (t) => {
  const { repo, run } = await makeFixture(t);
  const runtimeRoot = path.dirname(path.dirname(cli));
  const { version } = JSON.parse(await readFile(path.join(runtimeRoot, "package.json"), "utf8"));
  assert.match(await run(["version"]), new RegExp(`^Field Report ${version}\\nRuntime source: `));

  const idOut = JSON.parse(await run(["identity", "--role", "owner"]));
  assert.equal(idOut.key, "sample/owner");
  assert.equal(idOut.fallback, "sample/owner-2");

  const wf = await run(["workflow", "workstream"]);
  assert.match(wf, /The user's word always rules/);
  assert.doesNotMatch(wf, /--next/, "R11: --next sticky note must be dropped");

  const help = await run(["help"]);
  assert.doesNotMatch(help, /--next|waive|gate checkout|gate commit|hook install/);
  assert.match(help, /fr project remove <id> \[--with-reviews\]/);
  assert.match(help, /fr decide/);
  assert.match(help, /fr gate crr/);
});

test("R1, R5, R6, R7, R9, R12, R14: full branch-keyed CRR + MRR + fr decide + fr accept + --with-reviews lifecycle", async (t) => {
  const { root, repo, run } = await makeFixture(t);
  await exec("git", ["checkout", "-b", "feat/pr1"], { cwd: repo });

  // R14 & C9: before commits or MRR on feature branch, fr status prints MRR: no MRR plus closing reminder
  const initialStatus = await run(["status"]);
  assert.match(initialStatus, /MRR: no MRR/);
  assert.match(initialStatus, /Reviews never require permission\. Do not auto-open a pull request/);

  // Create a docs/plans/plan.md on baseHead to verify L5: NOT auto-loaded unless --brr is passed
  await exec("git", ["checkout", "main"], { cwd: repo });
  await exec("git", ["branch", "-D", "feat/pr1"], { cwd: repo });
  await writeFile(path.join(repo, "plan.md"), "Explicit plan doc context\n");
  await exec("git", ["add", "plan.md"], { cwd: repo });
  await exec("git", ["commit", "-m", "add plan"], { cwd: repo });
  await exec("git", ["push", "origin", "main"], { cwd: repo });
  await exec("git", ["checkout", "-b", "feat/pr1"], { cwd: repo });

  // R5 & L6: stage a change and run CRR via --brief / --record on ANY model (including unlisted local model!)
  await writeFile(path.join(repo, "README.md"), "feature change\n");
  await exec("git", ["add", "README.md"], { cwd: repo });

  // R6: record verbatim user quote with fr decide
  assert.match(await run(["decide", "Ship PR 1 first, defer Battlefield UI to PR 2"]), /Recorded decision 1/);

  const crrBriefOut = JSON.parse(await run(["crr", "--brief", "--model", "local-qwen-coder"]));
  assert.equal(crrBriefOut.brief.kind, "crr");
  assert.equal(crrBriefOut.brief.model, "local-qwen-coder");
  assert.equal(crrBriefOut.execution.conversationInheritance, "none");
  assert.equal(crrBriefOut.execution.mcp, "none");
  assert.match(crrBriefOut.inspection.command, /^git diff --no-ext-diff --no-textconv /);
  assert.match(crrBriefOut.prompt, /Decisions recorded by the agent \(fr decide — agent-transcribed; verify against hook-captured user prompts when present\):/);
  assert.doesNotMatch(crrBriefOut.prompt, /USER CONTRACT/, "R13: CRR must never run buildUserContract");

  const crrFile = path.join(root, "crr-no-go.json");
  await writeFile(crrFile, JSON.stringify(makeEnvelope("NO_GO", { mrr: false, findings: ["Minor staging gap"] })));
  await assert.rejects(run(["crr", "--record", crrFile, "--brief-id", crrBriefOut.brief.id]), (err) => err.code === 1 && /CRR \(local-qwen-coder\): NO_GO/.test(err.stdout));
  await assert.rejects(run(["gate", "crr"]), (err) => err.code === 1 && /crr gate @ [0-9a-f]{12}: BLOCKED/.test(err.stdout));

  // R5: one verdict per staged tree, no shopping!
  await assert.rejects(run(["crr", "--brief"]), /crr already reviewed staged tree .* \(NO_GO\)/);

  // Commit anyway (WIP/owner judgment; R5: CRR NO_GO never blocks fr gate open!)
  await exec("git", ["commit", "-m", "feat: initial PR 1"], { cwd: repo });

  // Still no MRR -> fr status prints MRR: no MRR (while also showing CRR score/findings!)
  const statusBeforeMrr = await run(["status"]);
  assert.match(statusBeforeMrr, /CRR: crr \[local-qwen-coder\]: NO_GO/);
  assert.match(statusBeforeMrr, /MRR: no MRR/);

  // R9 & L5: --brief / --record works for ANY configured model; --brr included ONLY when explicitly passed
  const cBrief = JSON.parse(await run(["mrr", "--brief", "--seat", "correctness"]));
  const dBrief = JSON.parse(await run(["mrr", "--brief", "--seat", "design"]));
  const iBriefNoBrr = JSON.parse(await run(["mrr", "--brief", "--seat", "intent"]));
  assert.doesNotMatch(iBriefNoBrr.prompt, /Explicit plan doc context/, "L5: no auto plan loading without --brr");
  const iBrief = JSON.parse(await run(["mrr", "--brief", "--seat", "intent", "--brr", path.join(repo, "plan.md")]));
  assert.doesNotMatch(cBrief.prompt, /USER CONTRACT/, "R13: correctness never gets USER CONTRACT");
  assert.doesNotMatch(dBrief.prompt, /USER CONTRACT/, "R13: design never gets USER CONTRACT");
  assert.match(iBrief.prompt, /## USER CONTRACT/, "R13: intent gets USER CONTRACT");
  assert.match(iBrief.prompt, /Plan document \(--brr — context, not hook-verified user words\)/, "L5: explicit --brr context label");
  assert.match(iBrief.prompt, /LIMITATION: NO HOOK-CAPTURED USER PROMPTS/, "R8: intent never throws when no session prompts exist");

  const cFile = path.join(root, "c.json");
  const dFile = path.join(root, "d.json");
  const iFile = path.join(root, "i.json");
  const bigPadding = " ".repeat(105_000);
  await writeFile(cFile, `${bigPadding}${JSON.stringify(makeEnvelope("GO", { questions: ["Keep default port 4177?"] }))}`);
  await writeFile(dFile, JSON.stringify({ ...makeEnvelope("NO_GO", { findings: ["Unlikely edge case"] }), unresolved: ["Open follow-up"] }));
  await writeFile(iFile, JSON.stringify(makeEnvelope("GO")));

  await assert.rejects(run(["mrr", "--record", cFile, "--brief-id", cBrief.brief.id, "--reviewer", "rev-1"]));
  await assert.rejects(run(["mrr", "--record", dFile, "--brief-id", dBrief.brief.id, "--reviewer", "rev-2"]));
  await assert.rejects(run(["mrr", "--record", iFile, "--brief-id", iBrief.brief.id, "--reviewer", "rev-3"]), (err) => (
    /F1: Unlikely edge case/.test(err.stdout)
    && /Findings: Unlikely edge case/.test(err.stdout)
    && /Unresolved: Open follow-up/.test(err.stdout)
  ));

  // L4 & P3: --actor required (non-empty), no Intent Playback or reports/*.md; fr accept prints explicit user acceptance reminder; human acceptance clears F1/F2 and surfaces questions (R7)
  await assert.rejects(run(["accept", "F1", "--reason", "fine"]), /Specify --actor/);
  const accept1Out = await run(["accept", "F1", "--reason", "Fails safe", "--actor", "hari"]).catch((err) => err.stdout);
  assert.match(accept1Out, /Record it only when the user explicitly accepted the finding\./, "P3: restored fr accept reminder");
  const acceptedOut = await run(["accept", "F2", "--reason", "Tracked separately", "--actor", "hari"]);
  assert.match(acceptedOut, /Record it only when the user explicitly accepted the finding\./);
  assert.match(acceptedOut, /READY on this HEAD/);
  assert.doesNotMatch(acceptedOut, /Intent Playback|Field Report saved:/);
  assert.match(acceptedOut, /Questions for the user/);
  assert.match(acceptedOut, /Keep default port 4177\?/);

  // R5 & P3: earlier CRR NO_GO does NOT block fr gate open, and per-seat Findings/Unresolved lines appear!
  const gateOpenOut = await run(["gate", "open"]);
  assert.match(gateOpenOut, /READY on this HEAD/);
  assert.match(gateOpenOut, /Field Report does not open the pull request\./);
  assert.match(gateOpenOut, /by rev-1/);
  assert.match(gateOpenOut, /Findings: Unlikely edge case/, "P3: per-seat Findings line");
  assert.match(gateOpenOut, /Unresolved: Open follow-up/, "P3: per-seat Unresolved line");
  assert.match(gateOpenOut, /Signals: necessity necessary/);
  assert.match(gateOpenOut, /Keep default port 4177\?/);

  // R12: fr project remove preserves stored records unless --with-reviews is passed
  await assert.rejects(run(["project", "remove", "sample"]), /Pass --with-reviews to confirm/);
  assert.match(await run(["project", "remove", "sample", "--with-reviews"]), /Removed project sample and 1 reviewed branch record\(s\): feat\/pr1/);
});

test("F1 f747ac7: carried GO ancestry is bounded strictly to baseHead..head so reused branch names never inherit pre-merge GOs", async (t) => {
  const { root, repo, origin, run } = await makeFixture(t);
  await exec("git", ["checkout", "-b", "feat/reused"], { cwd: repo });
  await writeFile(path.join(repo, "a.txt"), "v1\n");
  await exec("git", ["add", "a.txt"], { cwd: repo });
  await exec("git", ["commit", "-m", "v1"], { cwd: repo });

  for (const role of ["correctness", "design", "intent"]) {
    const b = JSON.parse(await run(["mrr", "--brief", "--seat", role]));
    const f = path.join(root, `v1-${role}.json`);
    await writeFile(f, JSON.stringify(makeEnvelope("GO")));
    await run(["mrr", "--record", f, "--brief-id", b.brief.id]).catch(() => {});
  }
  assert.match(await run(["gate", "open"]), /READY on this HEAD/);

  // Simulate merging feat/reused into origin/main, then reusing branch name feat/reused for new work
  await exec("git", ["checkout", "main"], { cwd: repo });
  await exec("git", ["merge", "--ff-only", "feat/reused"], { cwd: repo });
  await exec("git", ["push", "origin", "main"], { cwd: repo });
  await exec("git", ["branch", "-D", "feat/reused"], { cwd: repo });
  await exec("git", ["checkout", "-b", "feat/reused"], { cwd: repo });
  await writeFile(path.join(repo, "b.txt"), "v2\n");
  await exec("git", ["add", "b.txt"], { cwd: repo });
  await exec("git", ["commit", "-m", "v2"], { cwd: repo });

  await assert.rejects(run(["gate", "open"]), (err) => /missing correctness review/.test(err.stdout || err.stderr), "pre-merge GOs on baseHead must not carry forward");

  // C1: recording two seats with the same reviewer ID blocks fr gate open
  for (const [role, rev] of [["correctness", "same-agent"], ["design", "same-agent"], ["intent", "other-agent"]]) {
    const b = JSON.parse(await run(["mrr", "--brief", "--seat", role]));
    const f = path.join(root, `v2-${role}.json`);
    await writeFile(f, JSON.stringify(makeEnvelope("GO")));
    await run(["mrr", "--record", f, "--brief-id", b.brief.id, "--reviewer", rev]).catch(() => {});
  }
  await assert.rejects(run(["gate", "open"]), (err) => /Review seats require distinct reviewer IDs/.test(err.stdout || err.stderr));
});

test("L1, L2, L3 & L6: end-to-end scripts/install.mjs preserves v2 projects, cleans pre-commit hooks & onboarding, and skips absent hosts", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-e2e-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, "home");
  const stateRoot = path.join(root, "state");
  const cfgPath = path.join(root, "config.json");
  const projectRepo = path.join(root, "project-repo");
  await exec("git", ["init", "-b", "main", projectRepo]);

  // Seed legacy pre-commit hook + preserved user hook
  const hook = path.join(projectRepo, ".git", "hooks", "pre-commit");
  await exec("mkdir", ["-p", path.dirname(hook)]);
  await writeFile(`${hook}.field-report-preserved`, "#!/bin/sh\necho user-hook\n", { mode: 0o755 });
  await writeFile(hook, "#!/bin/sh\n# field-report-commit-gate:v4\nexec '/usr/local/bin/fr' gate checkout\n", { mode: 0o755 });

  // Seed v2 state root with workstreams/ and registered project
  await exec("mkdir", ["-p", path.join(stateRoot, "workstreams"), path.join(stateRoot, "projects")]);
  await writeFile(path.join(stateRoot, "config.json"), JSON.stringify({ schemaVersion: 2 }));
  await writeFile(path.join(stateRoot, "projects", "demo.json"), JSON.stringify({ id: "demo", label: "Demo", repoPath: projectRepo }));

  // Seed only .claude + stale host-onboarding.md + leftover ~/.cursor/rules/field-report.mdc (absent codex/agy/devin)
  await exec("mkdir", ["-p", path.join(home, ".claude"), path.join(home, ".local", "share", "field-report"), path.join(home, ".cursor", "rules")]);
  await writeFile(path.join(home, ".local", "share", "field-report", "host-onboarding.md"), "stale\n");
  await writeFile(path.join(home, ".cursor", "rules", "field-report.mdc"), "legacy cursor rule\n");

  const installScript = path.resolve("scripts/install.mjs");
  const out = (await exec(process.execPath, [installScript], {
    env: {
      ...process.env,
      HOME: home,
      ZDOTDIR: home,
      FIELD_REPORT_HOME: home,
      FIELD_REPORT_STATE_ROOT: stateRoot,
      FIELD_REPORT_CONFIG: cfgPath
    }
  })).stdout;

  assert.match(out, /NOTICE: Moved legacy v2 workstream state aside:/);
  assert.match(out, /NOTICE: Preserved 1 registered project\(s\).*demo/);
  assert.match(out, /MODIFIED .*host-onboarding\.md: removed stale legacy file/);
  assert.match(out, /MODIFIED .*field-report\.mdc: removed stale legacy file/);
  assert.match(out, /MODIFIED .*pre-commit \(demo\): removed Field Report pre-commit hook and restored \.field-report-preserved/);
  assert.match(out, /skipped absent hosts: codex, devin, agy/);

  assert.equal(await readFile(hook, "utf8"), "#!/bin/sh\necho user-hook\n");
  await assert.rejects(readFile(path.join(home, ".codex", "hooks.json"), "utf8"));
  await assert.rejects(readFile(path.join(home, ".config", "devin", "config.json"), "utf8"));
});
