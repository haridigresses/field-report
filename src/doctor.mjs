import { execFile } from "node:child_process";
import { access, constants, readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { skillHostDirs, SKILL_NAMES } from "./install.mjs";
import { REVIEW_ROLES } from "./seats.mjs";

// fr doctor checks that this machine can run the loop: launchers, skills,
// state, the seat config, the CLIs each configured model needs, gh, and each
// project's hook. It only reads; it never installs or edits anything.

export function defaultProbe() {
  return {
    run: (command, args, options = {}) => new Promise((resolve) => {
      execFile(command, args, { timeout: 30_000, ...options }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") }));
    }),
    exists: async (file) => { try { await access(file); return true; } catch { return false; } },
    readlink: async (file) => { try { return await readlink(file); } catch { return null; } },
    read: async (file) => { try { return await readFile(file, "utf8"); } catch { return null; } },
    executable: async (file) => { try { await access(file, constants.X_OK); return true; } catch { return false; } },
    list: async (dir) => { try { return await readdir(dir); } catch { return null; } }
  };
}

// The program a launch template runs: the first word of its first command
// that is not cd, test or command.
export function launchBinary(template) {
  for (const segment of template.split(/&&|\|\||;|\|/)) {
    const words = segment.trim().split(/\s+/).filter((word) => word !== "command");
    if (words[0] && !["cd", "test", "["].includes(words[0])) return words[0];
  }
  return null;
}

export async function doctor({ runtimeRoot, stateRoot, home = os.homedir(), env = process.env, nodeVersion = process.versions.node, loadConfig, projects = null, probe = defaultProbe() }) {
  const results = [];
  const add = (level, label, detail) => results.push({ level, label, detail });

  const major = Number(String(nodeVersion).split(".")[0]);
  if (major >= 20) add("ok", "node", `v${nodeVersion}`); else add("fail", "node", `v${nodeVersion}; Field Report needs Node 20 or newer`);

  const git = await probe.run("git", ["--version"]);
  if (git.code === 0) add("ok", "git", git.stdout.trim()); else add("fail", "git", "git is not on PATH");

  const binDir = path.join(home, ".local", "bin");
  if (await probe.exists(path.join(binDir, "fr"))) add("ok", "fr launcher", path.join(binDir, "fr"));
  else add("fail", "fr launcher", `missing ${path.join(binDir, "fr")}; run node scripts/install.mjs from the Field Report checkout`);
  const onPath = String(env.PATH || "").split(path.delimiter).map((entry) => path.resolve(entry)).includes(path.resolve(binDir));
  if (onPath) add("ok", "PATH", `${binDir} is on PATH`); else add("warn", "PATH", `${binDir} is not on PATH; add it so agents can run fr`);

  for (const host of skillHostDirs(home)) {
    const missing = [];
    const elsewhere = [];
    for (const name of SKILL_NAMES) {
      const target = await probe.readlink(path.join(host, name));
      if (!target) missing.push(name);
      else if (path.resolve(host, target) !== path.join(runtimeRoot, "skills", name)) elsewhere.push(`${name} -> ${target}`);
    }
    if (missing.length) add("fail", `skills ${host}`, `missing ${missing.join(", ")}; run node scripts/install.mjs`);
    else if (elsewhere.length) add("warn", `skills ${host}`, `linked to another checkout: ${elsewhere.join("; ")}`);
    else add("ok", `skills ${host}`, "linked to this checkout");
  }

  const initialized = await probe.exists(path.join(stateRoot, "config.json"));
  if (initialized) add("ok", "state", stateRoot);
  else add("fail", "state", `${stateRoot} is not initialized; run fr init`);
  // Read project files directly: the store would initialize missing folders.
  if (projects == null) {
    projects = [];
    for (const file of initialized ? ((await probe.list(path.join(stateRoot, "projects"))) || []).filter((name) => name.endsWith(".json")).sort() : []) {
      try {
        const project = JSON.parse(await probe.read(path.join(stateRoot, "projects", file)));
        if (!project?.id || !project?.repoPath) throw new Error("missing id or repoPath");
        projects.push(project);
      } catch (error) { add("fail", `project file ${file}`, `unreadable: ${error.message}`); }
    }
  }

  let config = null;
  try { config = loadConfig(); add("ok", "config", "parsed"); }
  catch (error) { add("fail", "config", error.message); }
  if (config) {
    const seated = new Set(REVIEW_ROLES.flatMap((role) => config.seats[role]));
    const searchPath = [...String(env.PATH || "").split(path.delimiter).filter(Boolean), binDir];
    for (const model of Object.values(config.models)) {
      const binary = launchBinary(model.launch);
      const found = binary && (await Promise.all(searchPath.map((dir) => probe.executable(path.join(dir, binary))))).some(Boolean);
      if (found) add("ok", `launch ${model.id}`, `${binary} found`);
      else add(seated.has(model.id) ? "fail" : "warn", `launch ${model.id}`, `${binary || "no command"} is not on PATH${seated.has(model.id) ? "" : " (this model fills no seat)"}`);
    }
  }

  const gh = await probe.run("gh", ["auth", "status"]);
  if (gh.code === 0) add("ok", "gh", "signed in");
  else add("warn", "gh", gh.code === "ENOENT" ? "gh is not installed; fr gate bots needs it" : "gh is not signed in; run gh auth login (fr gate bots needs it)");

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
