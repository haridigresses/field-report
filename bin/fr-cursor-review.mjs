#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Launch cursor-agent with HOME pointed at a temp dir holding an empty
// user-level ~/.cursor/mcp.json and a copy of the user's CLI config patched
// to be read-only: no file writes and only read-only inspection commands.
// Cursor's sandbox stays off (passed here, and checked by assertSandboxOff):
// with it on, shell commands outside the allow list can write. The real
// config is never edited.
// Repository-scoped Cursor MCP in the working tree is not hidden; reviewers
// are still told not to use MCP.

const EMPTY = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;
// git diff/show/log can write with --output and run programs with
// --ext-diff, so those options are denied; rg is left out because --pre runs
// programs.
export const READ_ONLY_PERMISSIONS = {
  allow: ["git:diff --no-ext-diff*", "git:show*", "git:log*", "cat", "head", "tail", "wc", "grep", "ls"].map((command) => `Shell(${command})`),
  deny: ["Write(**)", "Write(/**)", "Shell(git:*--output*)", "Shell(git:*--ext-diff*)"]
};

export function readOnlyConfig(text) {
  let config = {};
  try { config = JSON.parse(text); } catch {}
  if (!config || typeof config !== "object" || Array.isArray(config)) config = {};
  return { version: 1, ...config, approvalMode: "allowlist", sandbox: { ...(config.sandbox || {}), mode: "disabled" }, permissions: READ_ONLY_PERMISSIONS };
}

export function userMcpPath(home = os.homedir()) {
  return path.join(home, ".cursor", "mcp.json");
}

export function isolatedCursorHome(realHome = os.homedir(), platform = process.platform) {
  const home = mkdtempSync(path.join(os.tmpdir(), "fr-cursor-review-"));
  const cursor = path.join(home, ".cursor");
  mkdirSync(cursor, { recursive: true });
  writeFileSync(path.join(cursor, "mcp.json"), EMPTY, { mode: 0o600 });
  const config = path.join(realHome, ".cursor", "cli-config.json");
  writeFileSync(path.join(cursor, "cli-config.json"), `${JSON.stringify(readOnlyConfig(existsSync(config) ? readFileSync(config, "utf8") : "{}"), null, 2)}\n`, { mode: 0o600 });
  const state = path.join(realHome, ".cursor", "agent-cli-state.json");
  if (existsSync(state)) symlinkSync(state, path.join(cursor, "agent-cli-state.json"));
  // macOS security resolves its default login keychain relative to HOME.
  // Keep that existing path available without copying secrets or linking Library.
  if (platform === "darwin") {
    const keychain = path.join(realHome, "Library", "Keychains", "login.keychain-db");
    if (existsSync(keychain)) {
      const directory = path.join(home, "Library", "Keychains");
      mkdirSync(directory, { recursive: true });
      symlinkSync(keychain, path.join(directory, "login.keychain-db"));
    }
  }
  return home;
}

// With Cursor's sandbox on, shell commands outside the allow list still run
// and can write to the checkout, so the deny rules no longer hold.
export function assertSandboxOff(args) {
  const values = args.flatMap((arg, i) => arg === "--sandbox" ? [args[i + 1]] : arg.startsWith("--sandbox=") ? [arg.slice("--sandbox=".length)] : []);
  if (values.some((value) => value !== "disabled")) throw new Error("--sandbox must be disabled: with Cursor's sandbox on, shell commands outside the allow list can write to the checkout. If a host blocks the launch, allow fr-cursor-review in that host's permissions instead.");
}

export async function runWithEmptyUserMcp(command, args, { home = os.homedir(), env = process.env, spawnFn = spawn } = {}) {
  assertSandboxOff(args);
  const fullArgs = args.some((arg) => arg === "--sandbox" || arg.startsWith("--sandbox=")) ? args : ["--sandbox", "disabled", ...args];
  const isolated = isolatedCursorHome(home);
  const childEnv = { ...env, HOME: isolated };
  const cleanup = () => { try { rmSync(isolated, { recursive: true, force: true }); } catch {} };
  return new Promise((resolve, reject) => {
    const child = spawnFn(command, fullArgs, { stdio: "inherit", env: childEnv });
    const onSigint = () => { try { child.kill("SIGINT"); } catch {} };
    const onSigterm = () => { try { child.kill("SIGTERM"); } catch {} };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    const finish = (next) => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      cleanup();
      next();
    };
    child.on("error", (error) => finish(() => reject(error)));
    child.on("exit", (code, signal) => finish(() => resolve(signal ? 1 : code ?? 1)));
  });
}

// Compare real file URLs, so a path with spaces or through a symlink still runs.
function isMain() {
  try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
}

if (isMain()) {
  runWithEmptyUserMcp("cursor-agent", process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`fr-cursor-review: ${error.message}`);
    process.exitCode = 1;
  });
}
