import { execFile } from "node:child_process";
import { access, constants, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { detectInstalledHosts, hasOurEntry, HOSTS, SKILL_NAMES } from "./hosts.mjs";

// fr doctor only reads. It checks the tools, the install (fr, skills, hooks),
// the state folder, the config, and each launch command's program.

export function defaultProbe() {
  return {
    run: (command, args, options = {}) => new Promise((resolve) => {
      execFile(command, args, { timeout: 30_000, ...options }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") }));
    }),
    exists: async (file) => { try { await access(file); return true; } catch { return false; } },
    readlink: async (file) => { try { return await readlink(file); } catch { return null; } },
    read: async (file) => { try { return await readFile(file, "utf8"); } catch { return null; } },
    executable: async (file) => { try { await access(file, constants.X_OK); return true; } catch { return false; } }
  };
}

// The program a launch template runs: the first word of its first command
// that is not cd, test or command, after any leading NAME=value.
export function launchBinary(template) {
  for (const segment of template.split(/&&|\|\||;|\|/)) {
    const words = segment.trim().split(/\s+/).filter((word) => word !== "command");
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] || "")) words.shift();
    if (words[0] && !["cd", "test", "["].includes(words[0])) return words[0];
  }
  return null;
}

export async function doctor({ runtimeRoot, stateRoot, home, env = process.env, nodeVersion = process.versions.node, loadConfig, configFileHint = "the config file", probe = defaultProbe() }) {
  const results = [];
  const add = (level, label, detail) => results.push({ level, label, detail });
  const pathDirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const onPath = async (binary) => (await Promise.all(pathDirs.map((dir) => probe.executable(path.join(dir, binary))))).some(Boolean);

  const major = Number(String(nodeVersion).split(".")[0]);
  if (major >= 20) add("ok", "node", `v${nodeVersion}`); else add("fail", "node", `v${nodeVersion}; Field Report needs Node 20 or newer`);
  const git = await probe.run("git", ["--version"]);
  if (git.code === 0) add("ok", "git", git.stdout.trim()); else add("fail", "git", "git is not on PATH");
  const gh = await probe.run("gh", ["auth", "status"]);
  if (gh.code === 0) add("ok", "gh", "signed in");
  else add("warn", "gh", gh.code === "ENOENT" ? "gh is not installed; fr gate bots needs it" : "gh is not signed in; run gh auth login (fr gate bots needs it)");

  const binDir = path.join(home, ".local", "bin");
  if (await onPath("fr")) add("ok", "fr", "on PATH");
  else if (await probe.exists(path.join(binDir, "fr"))) add("fail", "fr", `${binDir} is not on PATH; add export PATH="${binDir}:$PATH" to your shell profile`);
  else add("fail", "fr", "not installed; run node scripts/install.mjs from the Field Report checkout");

  const present = new Set(await detectInstalledHosts(home, env));
  for (const host of HOSTS.filter((item) => present.has(item.id))) {
    const dir = path.join(home, host.skills);
    const missing = [];
    for (const name of SKILL_NAMES) {
      const target = await probe.readlink(path.join(dir, name));
      if (!target || path.resolve(dir, target) !== path.join(runtimeRoot, "skills", name)) missing.push(name);
    }
    if (missing.length) add("fail", `${host.id} skills`, `${missing.join(", ")} not linked to this checkout in ${dir}; run node scripts/install.mjs`);
    else add("ok", `${host.id} skills`, `linked in ${dir}`);
  }
  for (const host of HOSTS.filter((item) => present.has(item.id))) {
    const file = path.join(home, host.hookFile);
    let root = null;
    try { root = JSON.parse(await probe.read(file) || "null"); } catch {}
    const missing = Object.keys(host.events).filter((hook) => !hasOurEntry(root, host, hook)).map((hook) => host.events[hook]);
    if (!missing.length) add("ok", `${host.id} hook`, `${Object.values(host.events).join(" and ")} entries in ${file}`);
    else add("fail", `${host.id} hook`, `no ${missing.join(" or ")} entry in ${file}; run node scripts/install.mjs`);
  }

  if (await probe.exists(stateRoot)) add("ok", "state", stateRoot);
  else add("fail", "state", `${stateRoot} does not exist; run node scripts/install.mjs`);

  let config = null;
  try { config = loadConfig(); add("ok", "config", "parsed"); }
  catch (error) { add("fail", "config", error.message); }
  if (config) {
    // A missing CLI is a warning: the example names more CLIs than most
    // people have. Only a seat with no runnable model fails.
    const runnable = new Set();
    for (const model of Object.values(config.models)) {
      const binary = launchBinary(model.launch);
      // fr-cursor-review lives beside fr even before PATH is fixed, and runs cursor-agent.
      const missing = [];
      if (!binary || !(await onPath(binary) || await probe.executable(path.join(binDir, binary)))) missing.push(binary || "no program");
      if (binary === "fr-cursor-review" && !(await onPath("cursor-agent"))) missing.push("cursor-agent");
      if (!missing.length) { runnable.add(model.id); add("ok", `launch ${model.id}`, `${binary} found`); }
      else add("warn", `launch ${model.id}`, `${missing.join(" and ")} not on PATH; trim the config to the CLIs you have (fr ui, or ${configFileHint})`);
    }
    // Only the panel, and the purpose models when design is in it, run on every
    // MRR; another seat that can't run is a warning.
    const required = new Set([...config.panel, ...(config.panel.includes("design") ? ["purpose"] : [])]);
    for (const [role, ids] of [...Object.entries(config.seats), ...(config.purpose.length ? [["purpose", config.purpose]] : [])]) {
      if (ids.some((id) => runnable.has(id))) continue;
      if (required.has(role)) add("fail", `seat ${role}`, `no model in this seat can run (${ids.join(", ")}); add one whose CLI you have (fr ui, or ${configFileHint})`);
      else add("warn", `seat ${role}`, `no model in this seat can run (${ids.join(", ")}); it isn't in the panel, so MRR runs it only when asked`);
    }
  }

  return results;
}

export function formatDoctor(results) {
  const tag = { ok: "ok  ", warn: "WARN", fail: "FAIL" };
  const lines = results.map((item) => `${tag[item.level]} ${item.label}: ${item.detail}`);
  const fails = results.filter((item) => item.level === "fail").length;
  const warns = results.filter((item) => item.level === "warn").length;
  lines.push(fails ? `${fails} problem(s) to fix, ${warns} warning(s).` : `Ready${warns ? ` with ${warns} warning(s)` : ""}.`);
  return lines.join("\n");
}
