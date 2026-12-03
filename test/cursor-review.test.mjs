import "./seats-config.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertSandboxOff, isolatedCursorHome, READ_ONLY_PERMISSIONS, runWithEmptyUserMcp, userMcpPath } from "../bin/fr-cursor-review.mjs";

test("Cursor review helper does not write the live user MCP file", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-cursor-review-"));
  const mcp = userMcpPath(home);
  await mkdir(path.dirname(mcp), { recursive: true });
  const original = `${JSON.stringify({ mcpServers: { "agent-fixes": { command: "agent-fixes", args: ["mcp"] } } }, null, 2)}\n`;
  await writeFile(mcp, original, { mode: 0o600 });
  let childHome = null;
  const spawnFn = (_command, _args, options) => {
    childHome = options.env.HOME;
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(async () => {
      assert.notEqual(childHome, home);
      assert.deepEqual(JSON.parse(await readFile(path.join(childHome, ".cursor", "mcp.json"), "utf8")).mcpServers, {});
      assert.equal(await readFile(mcp, "utf8"), original);
      child.emit("exit", 0, null);
    });
    return child;
  };
  const code = await runWithEmptyUserMcp("cursor-agent", ["--version"], { home, spawnFn });
  assert.equal(code, 0);
  assert.equal(await readFile(mcp, "utf8"), original);
});

test("Cursor review helper writes empty user-level MCP and does not replace the live file", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-cursor-home-"));
  const mcp = userMcpPath(home);
  await mkdir(path.dirname(mcp), { recursive: true });
  await writeFile(mcp, `${JSON.stringify({ mcpServers: { keep: { command: "keep" } } })}\n`);
  const isolated = isolatedCursorHome(home);
  assert.notEqual(isolated, home);
  assert.deepEqual(JSON.parse(await readFile(path.join(isolated, ".cursor", "mcp.json"), "utf8")).mcpServers, {});
  assert.match(JSON.parse(await readFile(mcp, "utf8")).mcpServers.keep.command, /keep/);
  await rm(isolated, { recursive: true, force: true });
});

test("isolated Cursor home preserves only the macOS login keychain and cleanup preserves its target", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-cursor-library-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const keychains = path.join(home, "Library", "Keychains");
  await mkdir(keychains, { recursive: true });
  await mkdir(path.join(home, "Library", "Application Support"));
  const login = path.join(keychains, "login.keychain-db");
  await writeFile(login, "fake login keychain");
  await writeFile(path.join(keychains, "other.keychain-db"), "unrelated");
  const isolated = isolatedCursorHome(home, "darwin");
  t.after(() => rm(isolated, { recursive: true, force: true }));
  assert.equal(await readlink(path.join(isolated, "Library", "Keychains", "login.keychain-db")), login);
  assert.equal(existsSync(path.join(isolated, "Library", "Application Support")), false);
  assert.equal(existsSync(path.join(isolated, "Library", "Keychains", "other.keychain-db")), false);
  assert.deepEqual(JSON.parse(await readFile(userMcpPath(isolated), "utf8")), { mcpServers: {} });
  await rm(isolated, { recursive: true, force: true });
  assert.equal(await readFile(login, "utf8"), "fake login keychain");
});

test("isolated Cursor home tolerates a missing keychain and leaves non-macOS homes alone", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-cursor-no-keychain-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const platform of ["darwin", "linux"]) {
    const isolated = isolatedCursorHome(home, platform);
    t.after(() => rm(isolated, { recursive: true, force: true }));
    assert.equal(existsSync(path.join(isolated, "Library")), false);
  }
  await mkdir(path.join(home, "Library", "Keychains"), { recursive: true });
  await writeFile(path.join(home, "Library", "Keychains", "login.keychain-db"), "fake");
  const isolated = isolatedCursorHome(home, "linux");
  t.after(() => rm(isolated, { recursive: true, force: true }));
  assert.equal(existsSync(path.join(isolated, "Library")), false);
});

test("the isolated home gets a patched copy of the CLI config: no writes, read-only shell, the real file untouched", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "fr-cursor-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const real = path.join(home, ".cursor", "cli-config.json");
  await mkdir(path.dirname(real), { recursive: true });
  const original = `${JSON.stringify({ version: 1, model: { modelId: "x" }, approvalMode: "unrestricted", sandbox: { mode: "enabled", networkAccess: "allow" }, permissions: { allow: ["Shell(rm)", "Write(**)"], deny: [] } })}\n`;
  await writeFile(real, original);
  await writeFile(path.join(home, ".cursor", "agent-cli-state.json"), "{}");
  const isolated = isolatedCursorHome(home, "linux");
  t.after(() => rm(isolated, { recursive: true, force: true }));
  const copy = path.join(isolated, ".cursor", "cli-config.json");
  assert.equal(await readlink(copy).catch(() => null), null, "a copy, not a link");
  const patched = JSON.parse(await readFile(copy, "utf8"));
  assert.deepEqual(patched.model, { modelId: "x" }, "other settings carry over");
  assert.equal(patched.approvalMode, "allowlist");
  assert.equal(patched.sandbox.mode, "disabled");
  assert.deepEqual(patched.permissions, READ_ONLY_PERMISSIONS);
  for (const rule of ["Write(**)", "Write(/**)"]) assert.ok(READ_ONLY_PERMISSIONS.deny.includes(rule));
  assert.ok(READ_ONLY_PERMISSIONS.allow.every((rule) => /^Shell\((git:(diff --no-ext-diff|show|log)\*|cat|head|tail|wc|grep|ls)\)$/.test(rule)));
  assert.ok(!READ_ONLY_PERMISSIONS.allow.some((rule) => rule.includes("rg")), "rg --pre runs programs");
  for (const rule of ["Shell(git:*--output*)", "Shell(git:*--ext-diff*)"]) assert.ok(READ_ONLY_PERMISSIONS.deny.includes(rule));
  assert.equal(await readFile(real, "utf8"), original);
  assert.equal(await readlink(path.join(isolated, ".cursor", "agent-cli-state.json")), path.join(home, ".cursor", "agent-cli-state.json"));
});

test("fr-cursor-review runs when its path has a space or goes through a symlink", async (t) => {
  const { execFile } = await import("node:child_process");
  const { chmod, copyFile, symlink } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(os.tmpdir(), "fr cursor space-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = path.join(root, "with space", "fr-cursor-review.mjs");
  await mkdir(path.dirname(script), { recursive: true });
  await copyFile(path.resolve("bin/fr-cursor-review.mjs"), script);
  const link = path.join(root, "linked.mjs");
  await symlink(script, link);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "cursor-agent"), "#!/bin/sh\necho \"fake cursor-agent $*\"\n");
  await chmod(path.join(bin, "cursor-agent"), 0o755);
  const env = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` };
  for (const entry of [script, link]) {
    const { stdout } = await new Promise((resolve, reject) => execFile(process.execPath, [entry, "--print", "hi"], { env }, (error, out) => (error ? reject(error) : resolve({ stdout: out }))));
    assert.equal(stdout.trim(), "fake cursor-agent --sandbox disabled --print hi", entry);
  }
});


test("passes --sandbox disabled by default, preserves an explicit disabled flag, and refuses sandbox on", async () => {
  for (const args of [["--sandbox", "enabled"], ["--sandbox=enabled"], ["--print", "--sandbox"]]) assert.throws(() => assertSandboxOff(args), /--sandbox must be disabled/);
  for (const args of [["--sandbox", "disabled"], ["--sandbox=disabled"], ["--print"]]) assert.doesNotThrow(() => assertSandboxOff(args));
  const seen = [];
  const spawnFn = (_command, args) => {
    seen.push(args);
    const child = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit("exit", 0, null));
    return child;
  };
  await runWithEmptyUserMcp("cursor-agent", ["--print"], { spawnFn });
  await runWithEmptyUserMcp("cursor-agent", ["--sandbox", "disabled", "--print"], { spawnFn });
  await runWithEmptyUserMcp("cursor-agent", ["--sandbox=disabled", "--print"], { spawnFn });
  assert.deepEqual(seen, [
    ["--sandbox", "disabled", "--print"],
    ["--sandbox", "disabled", "--print"],
    ["--sandbox=disabled", "--print"]
  ]);
  for (const bad of [["--sandbox", "enabled"], ["--sandbox=enabled"], ["--print", "--sandbox"]]) {
    await assert.rejects(runWithEmptyUserMcp("cursor-agent", bad, { spawnFn }), /--sandbox must be disabled/);
  }
  assert.equal(seen.length, 3);
});
