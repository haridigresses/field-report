import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { findUntrustedCodexHooks, handleHostHook, hasInstalledHostHooks, installHostHooks } from "../src/host-hooks.mjs";
import { createStore } from "../src/store.mjs";

const exec = promisify(execFile);
const runtimeRoot = path.resolve(".");

test("R2, R3 & L3: installHostHooks configures passive hooks across installed hosts, strips PreToolUse, and skips absent hosts without creating empty config dirs", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-host-hooks-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  // Seed all 5 host roots plus legacy PreToolUse and cursor-onboarding.py entries
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await mkdir(path.join(home, ".config", "devin"), { recursive: true });
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "'/bin/fr' _hook pre-tool" }] },
        { matcher: "Write", hooks: [{ type: "command", command: "other-tool check" }] }
      ]
    }
  }));
  await mkdir(path.join(home, ".cursor"), { recursive: true });
  await writeFile(path.join(home, ".cursor", "hooks.json"), JSON.stringify({
    version: 1,
    hooks: {
      sessionStart: [
        { command: "agent-fixes hooks cursor session-start" },
        { command: "/usr/bin/python3 /Users/u/.local/share/field-report/cursor-onboarding.py" }
      ],
      beforeShellExecution: [{ command: "'/bin/fr' _hook pre-tool" }]
    }
  }));
  await mkdir(path.join(home, ".gemini", "config", "plugins", "field-report", "rules"), { recursive: true });
  await writeFile(path.join(home, ".gemini", "config", "plugins", "field-report", "rules", "AGENTS.md"), "legacy");

  const res = await installHostHooks({ frBin: "/Users/test/.local/bin/fr", repoRoot: runtimeRoot, home });
  assert.deepEqual(res.skipped, []);

  for (const [kind, file] of [
    ["codex", res.codexHooksPath],
    ["claude", res.claudeSettingsPath],
    ["cursor", res.cursorHooksPath],
    ["agy", res.agyHooksPath],
    ["devin", res.devinConfigPath]
  ]) {
    const raw = await readFile(file, "utf8");
    assert.equal(hasInstalledHostHooks(raw, kind), true, `${kind} hooks should be valid`);
    assert.doesNotMatch(raw, /_hook pre-tool/, `${kind} must have zero PreToolUse hooks`);
    assert.doesNotMatch(raw, /cursor-onboarding\.py/);
  }

  // Non-FR PreToolUse in Claude and non-FR sessionStart in Cursor preserved
  const claudeParsed = JSON.parse(await readFile(res.claudeSettingsPath, "utf8"));
  assert.equal(claudeParsed.hooks.PreToolUse.length, 1);
  assert.equal(claudeParsed.hooks.PreToolUse[0].hooks[0].command, "other-tool check");

  const cursorParsed = JSON.parse(await readFile(res.cursorHooksPath, "utf8"));
  assert.equal("beforeShellExecution" in cursorParsed.hooks, false);
  assert.equal(cursorParsed.hooks.sessionStart[0].command, "agent-fixes hooks cursor session-start");

  const devinRaw = await readFile(res.devinConfigPath, "utf8");
  assert.match(devinRaw, /_hook prompt-submit --host devin/, "P6: Devin hook explicitly passes --host devin");

  // Shell-level zero-exit fallback: even when frBin is missing on disk, executing the installed hook command exits 0 and emits valid JSON (R2)
  const missingFrRes = await installHostHooks({ frBin: path.join(home, "missing-bin", "fr"), repoRoot: runtimeRoot, home });
  const claudeCmd = JSON.parse(await readFile(missingFrRes.claudeSettingsPath, "utf8")).hooks.SessionStart[0].hooks[0].command;
  const cursorPromptCmd = JSON.parse(await readFile(missingFrRes.cursorHooksPath, "utf8")).hooks.beforeSubmitPrompt[0].command;
  assert.equal((await exec("sh", ["-c", claudeCmd])).stdout, "{}\n");
  assert.equal((await exec("sh", ["-c", cursorPromptCmd])).stdout, "{\"continue\":true}\n");

  // Legacy Antigravity rules/ removed, plugin.json present
  await assert.rejects(readFile(path.join(home, ".gemini", "config", "plugins", "field-report", "rules", "AGENTS.md"), "utf8"));
  assert.equal(JSON.parse(await readFile(res.agyPluginJsonPath, "utf8")).name, "field-report");

  // L3: Machine with only Claude and Cursor installed must NOT create .codex, .gemini, or .config/devin
  const partialHome = await mkdtemp(path.join(os.tmpdir(), "fr-host-hooks-partial-"));
  t.after(() => rm(partialHome, { recursive: true, force: true }));
  await mkdir(path.join(partialHome, ".claude"), { recursive: true });
  await mkdir(path.join(partialHome, ".cursor"), { recursive: true });

  const partialRes = await installHostHooks({ frBin: "/Users/test/.local/bin/fr", repoRoot: runtimeRoot, home: partialHome });
  assert.deepEqual(partialRes.installedHosts.sort(), ["claude", "cursor"]);
  assert.deepEqual(partialRes.skipped.sort(), ["agy", "codex", "devin"]);
  assert.equal(partialRes.codexHooksPath, null);
  assert.equal(partialRes.agyHooksPath, null);
  assert.equal(partialRes.devinConfigPath, null);
  await assert.rejects(access(path.join(partialHome, ".codex")));
  await assert.rejects(access(path.join(partialHome, ".gemini")));
  await assert.rejects(access(path.join(partialHome, ".config", "devin")));
});

test("R2, R3 & R8: handleHostHook emits 0 tokens ({}) on non-FR repos, exports FR_SESSION_ID, prints Devin --session, and always exits 0 on errors", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fr-hook-exec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const frRepo = path.join(root, "fr-repo");
  const otherRepo = path.join(root, "other-repo");
  await exec("git", ["init", "-b", "main", frRepo]);
  await exec("git", ["init", "-b", "main", otherRepo]);

  const store = createStore(path.join(root, "state"));
  await store.saveProject({ id: "demo", label: "Demo", repoPath: frRepo });

  // Non-FR repo -> {} across hosts (0 tokens)
  for (const stdin of [
    JSON.stringify({ hook_event_name: "SessionStart", session_id: "c1", cwd: otherRepo }),
    JSON.stringify({ hook_event_name: "sessionStart", conversation_id: "cur-1", workspace_roots: [otherRepo] }),
    JSON.stringify({ hookEventName: "SessionStart", conversationId: "agy-1", workspacePaths: [otherRepo] })
  ]) {
    const out = await handleHostHook("session-start", stdin, { store, cwd: otherRepo });
    assert.equal(out.exitCode, 0);
    assert.equal(out.stdout, "{}\n");
  }

  // Claude SessionStart exports FR_SESSION_ID via CLAUDE_ENV_FILE and emits Rule #1 banner
  const claudeEnvFile = path.join(root, "claude.env");
  const claudeRes = await handleHostHook("session-start", JSON.stringify({ hook_event_name: "SessionStart", session_id: "claude-sess-42", cwd: frRepo }), {
    store,
    cwd: frRepo,
    env: { CLAUDE_ENV_FILE: claudeEnvFile }
  });
  assert.equal(claudeRes.exitCode, 0);
  assert.match(await readFile(claudeEnvFile, "utf8"), /export FR_SESSION_ID='claude-sess-42'/);
  const claudeJson = JSON.parse(claudeRes.stdout);
  assert.match(claudeJson.hookSpecificOutput.additionalContext, /The user's word always rules/);
  assert.match(claudeJson.hookSpecificOutput.additionalContext, /--session claude-sess-42/);

  // Cursor sessionStart returns additional_context + env.FR_SESSION_ID
  const cursorRes = await handleHostHook("session-start", JSON.stringify({ hook_event_name: "sessionStart", conversation_id: "cur-99", workspace_roots: [frRepo] }), { store, cwd: frRepo });
  assert.equal(cursorRes.exitCode, 0);
  const cursorJson = JSON.parse(cursorRes.stdout);
  assert.equal(cursorJson.env.FR_SESSION_ID, "cur-99");
  assert.match(cursorJson.additional_context, /Field Report ACTIVE for repository 'demo'/);

  // Devin PostCompaction returns hookSpecificOutput.PostCompaction with --session banner
  const devinRes = await handleHostHook("session-start", JSON.stringify({ hook_event_name: "PostCompaction", session_id: "dev-77", cwd: frRepo }), { store, cwd: frRepo });
  assert.equal(devinRes.exitCode, 0);
  const devinJson = JSON.parse(devinRes.stdout);
  assert.equal(devinJson.hookSpecificOutput.hookEventName, "PostCompaction");
  assert.match(devinJson.hookSpecificOutput.additionalContext, /--session dev-77/);

  // Antigravity SessionStart returns injectSteps
  const agyRes = await handleHostHook("session-start", JSON.stringify({ hookEventName: "SessionStart", conversationId: "agy-55", workspacePaths: [frRepo] }), { store, cwd: frRepo });
  assert.equal(agyRes.exitCode, 0);
  assert.match(JSON.parse(agyRes.stdout).injectSteps[0].systemMessage.systemMessage, /Field Report ACTIVE/);

  // Internal store error STILL exits 0 with {} (R2)
  const brokenRes = await handleHostHook("session-start", "{\"cwd\":\"/tmp\"}", {
    store: { get root() { throw new Error("boom"); } }
  });
  assert.equal(brokenRes.exitCode, 0);
  assert.equal(brokenRes.stdout, "{}\n");
});

test("R4: findUntrustedCodexHooks detects missing or disabled trusted_hash in ~/.codex/config.toml", () => {
  const hooksPath = "/Users/test/.codex/hooks.json";
  const hooksRaw = JSON.stringify({
    hooks: {
      SessionStart: [
        { matcher: "startup|clear|compact", hooks: [{ type: "command", command: "'/bin/fr' _hook session-start" }] }
      ],
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "'/bin/fr' _hook prompt-submit" }] }
      ]
    }
  });
  assert.equal(findUntrustedCodexHooks(hooksRaw, "", hooksPath).length, 2);

  const trustedToml = [
    `[hooks.state."${hooksPath}:session_start:0:0"]`,
    `trusted_hash = "sha256:${"a".repeat(64)}"`,
    "",
    `[hooks.state."${hooksPath}:user_prompt_submit:0:0"]`,
    `trusted_hash = "sha256:${"b".repeat(64)}"`
  ].join("\n");
  assert.deepEqual(findUntrustedCodexHooks(hooksRaw, trustedToml, hooksPath), []);
});
