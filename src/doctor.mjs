import { execFile } from "node:child_process";
import { access, constants, readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findUntrustedCodexHooks, hasInstalledHostHooks } from "./host-hooks.mjs";
import {
  detectShellRcFootguns,
  hasLegacyHostRuleBlock,
  HOST_SPECS,
  REMOVED_SKILL_NAMES,
  SHELL_RC_FILES,
  SKILL_NAMES,
  zshenvHasDir
} from "./install.mjs";
import { normalizeId } from "./seats.mjs";

// fr doctor only reads; it never installs or edits anything (R3, R4).

export const BINARIES = { codex: "codex", claude: "claude", cursor: "cursor-agent", agy: "agy", devin: "devin" };
const WRAPPERS = { cursor: "fr-cursor-review", devin: "fr-devin-review" };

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

export function cursorModelIds(text) {
  return new Set(String(text).split("\n").map((line) => line.split(" - ")[0].trim()).filter((id) => /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)));
}

export function agyModelIds(text) {
  return new Set(String(text).split("\n").filter((line) => line.includes("\t")).map((line) => line.split("\t")[0].trim()).filter((id) => /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)));
}

export function devinModelIds(text) {
  let families;
  try { families = JSON.parse(text).families; } catch { return new Set(); }
  if (!Array.isArray(families)) return new Set();
  const names = families.flatMap((family) => [family?.slug, ...(Array.isArray(family?.aliases) ? family.aliases : []), ...(Array.isArray(family?.variants) ? family.variants.map((variant) => variant?.model_uid) : [])]);
  return new Set(names.filter((id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)));
}

export const MODEL_LISTS = {
  cursor: { args: ["--list-models"], parse: cursorModelIds },
  agy: { args: ["models"], parse: agyModelIds, bareIds: true },
  devin: { args: ["models", "list", "--format", "json"], parse: devinModelIds }
};

export function listedModel(launch, ids, cliModel) {
  const normalizedCli = normalizeId(cliModel);
  return ids.has(cliModel) || Boolean(MODEL_LISTS[launch]?.bareIds && normalizedCli && [...ids].some((id) => normalizeId(id) === normalizedCli));
}

export async function doctor({
  runtimeRoot,
  stateRoot,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
  loadConfig,
  projects = null,
  probe = defaultProbe()
}) {
  const results = [];
  const add = (level, label, detail) => results.push({ level, label, detail });

  const major = Number(String(nodeVersion).split(".")[0]);
  if (major >= 20) add("ok", "node", `v${nodeVersion}`);
  else add("fail", "node", `v${nodeVersion}; Field Report needs Node 20 or newer`);

  const git = await probe.run("git", ["--version"]);
  if (git.code === 0) add("ok", "git", git.stdout.trim());
  else add("fail", "git", "git is not on PATH");

  const binDir = path.join(home, ".local", "bin");
  if (await probe.executable(path.join(binDir, "fr"))) add("ok", "fr launcher", path.join(binDir, "fr"));
  else add("fail", "fr launcher", `missing or non-executable ${path.join(binDir, "fr")}; run node scripts/install.mjs`);

  const pathDirs = String(env.PATH || "").split(path.delimiter).filter(Boolean).map((entry) => path.resolve(entry));
  if (pathDirs.includes(path.resolve(binDir))) add("ok", "PATH", `${binDir} is on PATH`);
  else add("warn", "PATH", `${binDir} is not on PATH; run fr init or node scripts/install.mjs to add it to ~/.zshenv`);

  const zshenvPath = path.join(home, ".zshenv");
  const zshenvRaw = await probe.read(zshenvPath);
  const homebrewPresent = platform === "darwin" && await probe.exists("/opt/homebrew/bin");
  if (zshenvRaw != null) {
    const missingZshenv = [];
    if (!zshenvHasDir(zshenvRaw, "local-bin", home)) missingZshenv.push("~/.local/bin");
    if (homebrewPresent && !zshenvHasDir(zshenvRaw, "homebrew-bin", home)) missingZshenv.push("/opt/homebrew/bin");
    if (missingZshenv.length) {
      add("warn", "zshenv PATH", `${zshenvPath} is missing ${missingZshenv.join(", ")} on PATH for non-interactive GUI shells; run fr init or node scripts/install.mjs`);
    } else {
      add("ok", "zshenv PATH", `${zshenvPath} exports PATH for non-interactive GUI shells`);
    }
  } else {
    add("warn", "zshenv PATH", `${zshenvPath} not found; run fr init or node scripts/install.mjs so non-interactive GUI shells resolve fr and gh`);
  }

  // Read-only audit of shell rc files for claude --system-prompt-file without --append-system-prompt-file (R4).
  for (const rcName of SHELL_RC_FILES) {
    const rcPath = path.join(home, rcName);
    const rcText = await probe.read(rcPath);
    if (!rcText) continue;
    for (const issue of detectShellRcFootguns(rcText)) {
      add("warn", `shell ${rcName}:${issue.line}`, `${issue.detail} (${rcPath})`);
    }
  }

  // Determine which of the 5 hosts are installed/present on this machine (L3).
  const presentHosts = new Set();
  for (const spec of HOST_SPECS) {
    const dirExists = (await probe.exists(spec.rootDir(home))) ||
      (spec.altRootDir ? await probe.exists(spec.altRootDir(home)) : false);
    const binOk = dirExists ? true : (await probe.run(spec.binary, ["--version"])).code === 0;
    if (dirExists || binOk) presentHosts.add(spec.id);
  }

  // Skill links across installed hosts (R3, L3).
  for (const spec of HOST_SPECS.filter((item) => presentHosts.has(item.id))) {
    const host = spec.skillsDir(home);
    const missing = [];
    const elsewhere = [];
    const stale = [];
    for (const name of SKILL_NAMES) {
      const target = await probe.readlink(path.join(host, name));
      if (!target) missing.push(name);
      else if (path.resolve(host, target) !== path.join(runtimeRoot, "skills", name)) elsewhere.push(`${name} -> ${target}`);
    }
    for (const removed of REMOVED_SKILL_NAMES) {
      if (await probe.readlink(path.join(host, removed))) stale.push(removed);
    }
    if (missing.length) add("fail", `skills ${host}`, `missing ${missing.join(", ")}; run node scripts/install.mjs`);
    else if (stale.length) add("warn", `skills ${host}`, `legacy skill link(s) still present (${stale.join(", ")}); run node scripts/install.mjs`);
    else if (elsewhere.length) add("warn", `skills ${host}`, `linked to another checkout: ${elsewhere.join("; ")}`);
    else add("ok", `skills ${host}`, "linked to this checkout");
  }

  // 1. Codex hooks + trusted_hash check in ~/.codex/config.toml (R3, R4, L3).
  if (presentHosts.has("codex")) {
    const codexHooksPath = path.join(home, ".codex", "hooks.json");
    const codexHooksRaw = await probe.read(codexHooksPath);
    if (hasInstalledHostHooks(codexHooksRaw, "codex")) {
      add("ok", "codex hooks", "SessionStart (startup|clear|compact) and UserPromptSubmit installed");
      const codexConfigPath = path.join(home, ".codex", "config.toml");
      const codexConfigRaw = await probe.read(codexConfigPath);
      const untrusted = findUntrustedCodexHooks(codexHooksRaw, codexConfigRaw, codexHooksPath);
      if (untrusted.length) {
        add("warn", "codex hook trust", `${untrusted.join(", ")} in ${codexHooksPath} lack a matching trusted_hash in ${codexConfigPath}; open Codex to approve/trust the hooks`);
      } else {
        add("ok", "codex hook trust", `trusted_hash present in ${codexConfigPath}`);
      }
    } else {
      add("warn", "codex hooks", `Field Report hooks missing or stale in ${codexHooksPath}; run fr init or node scripts/install.mjs`);
    }
  }

  // 2. Claude Code hooks + read-only disableAllHooks warning (R3, R4, L7).
  if (presentHosts.has("claude")) {
    const claudeSettingsPath = path.join(home, ".claude", "settings.json");
    const claudeSettingsRaw = await probe.read(claudeSettingsPath);
    if (hasInstalledHostHooks(claudeSettingsRaw, "claude")) add("ok", "claude hooks", "SessionStart, PreCompact, and UserPromptSubmit installed");
    else add("warn", "claude hooks", `Field Report hooks missing or stale in ${claudeSettingsPath}; run fr init or node scripts/install.mjs`);

    for (const [label, file] of [["claude settings", claudeSettingsPath], ["claude local settings", path.join(home, ".claude", "settings.local.json")]]) {
      const raw = await probe.read(file);
      if (!raw) continue;
      try {
        if (JSON.parse(raw)?.disableAllHooks === true) {
          add("warn", label, `disableAllHooks=true in ${file} disables Field Report SessionStart and prompt-capture hooks`);
        }
      } catch {}
    }
  }

  // 3. Cursor hooks (R3, L3).
  if (presentHosts.has("cursor")) {
    const cursorHooksPath = path.join(home, ".cursor", "hooks.json");
    const cursorHooksRaw = await probe.read(cursorHooksPath);
    if (hasInstalledHostHooks(cursorHooksRaw, "cursor")) add("ok", "cursor hooks", "sessionStart, preCompact, and beforeSubmitPrompt installed");
    else add("warn", "cursor hooks", `Field Report hooks missing or stale in ${cursorHooksPath}; run fr init or node scripts/install.mjs`);
  }

  // 4. Antigravity hooks + read-only disabled-plugin warning (R3, R4, L7).
  if (presentHosts.has("agy")) {
    const agyHooksPath = path.join(home, ".gemini", "config", "plugins", "field-report", "hooks.json");
    const agyHooksRaw = await probe.read(agyHooksPath);
    if (hasInstalledHostHooks(agyHooksRaw, "agy")) add("ok", "antigravity hooks", "SessionStart and PreInvocation installed");
    else add("warn", "antigravity hooks", `Field Report hooks missing or stale in ${agyHooksPath}; run fr init or node scripts/install.mjs`);

    const agyConfigPath = path.join(home, ".gemini", "config", "config.json");
    const agyConfigRaw = await probe.read(agyConfigPath);
    if (agyConfigRaw) {
      try {
        const parsedAgy = JSON.parse(agyConfigRaw);
        if (parsedAgy?.plugins?.["field-report"]?.enabled === false) {
          add("warn", "antigravity plugin", `field-report plugin is disabled in ${agyConfigPath}; run 'agy plugin enable field-report' or enable it in Settings`);
        }
      } catch {}
    }
  }

  // 5. Devin CLI hooks (R3, L3).
  if (presentHosts.has("devin")) {
    const devinConfigPath = path.join(home, ".config", "devin", "config.json");
    const devinCfgRaw = await probe.read(devinConfigPath);
    if (hasInstalledHostHooks(devinCfgRaw, "devin")) add("ok", "devin hooks", "SessionStart, PostCompaction, and UserPromptSubmit installed");
    else add("warn", "devin hooks", `Field Report hooks missing or stale in ${devinConfigPath}; run fr init or node scripts/install.mjs`);
  }

  // Warn read-only if legacy static global rule blocks or stale onboarding files remain (R3, L3).
  for (const [label, file] of [["claude CLAUDE.md", path.join(home, ".claude", "CLAUDE.md")], ["codex AGENTS.md", path.join(home, ".codex", "AGENTS.md")]]) {
    const raw = await probe.read(file);
    if (raw && hasLegacyHostRuleBlock(raw)) {
      add("warn", label, `legacy static Field Report marker block still present in ${file}; run fr init or node scripts/install.mjs to remove it`);
    }
  }
  for (const [staleLabel, stalePath] of [
    ["legacy host-onboarding.md", path.join(home, ".local", "share", "field-report", "host-onboarding.md")],
    ["legacy cursor-onboarding.py", path.join(home, ".local", "share", "field-report", "cursor-onboarding.py")],
    ["legacy cursor rule", path.join(home, ".cursor", "rules", "field-report.mdc")]
  ]) {
    if (await probe.exists(stalePath)) {
      add("warn", staleLabel, `stale ${stalePath} still present; run fr init or node scripts/install.mjs to remove it`);
    }
  }

  // State root check (R4).
  const initialized = await probe.exists(path.join(stateRoot, "config.json"));
  const hasV2Workstreams = await probe.exists(path.join(stateRoot, "workstreams"));
  if (!initialized) {
    add("fail", "state", `${stateRoot} is not initialized; run fr init`);
  } else if (hasV2Workstreams) {
    add("warn", "state", `legacy v2 workstreams/ directory detected in ${stateRoot}; run fr init or node scripts/install.mjs to move v2 state aside`);
  } else {
    add("ok", "state", stateRoot);
  }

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
  try { config = loadConfig(); add("ok", "seat config", "parsed"); }
  catch (error) { add("fail", "seat config", error.message); }

  if (config) {
    const models = [];
    for (const [role, seat] of Object.entries(config.seats)) {
      seat.models.forEach((model, index) => models.push({ ...model, role, isDefault: index === 0 }));
    }
    const cliLaunches = [...new Set(models.map((model) => model.launch).filter((launch) => launch !== "native"))];
    const available = { native: true };
    for (const launch of cliLaunches) {
      const binary = BINARIES[launch];
      const result = await probe.run(binary, ["--version"]);
      available[launch] = result.code === 0;
      const needed = models.some((model) => model.launch === launch && model.isDefault);
      if (available[launch]) add("ok", `${binary} CLI`, result.stdout.trim().split("\n")[0] || "found");
      else add(needed ? "fail" : "warn", `${binary} CLI`, `not found or not runnable; needed for ${models.filter((model) => model.launch === launch).map((model) => `${model.role}: ${model.id}`).join(", ")}`);
    }
    for (const launch of Object.keys(WRAPPERS).filter((item) => cliLaunches.includes(item))) {
      const wrapper = path.join(binDir, WRAPPERS[launch]);
      if (await probe.executable(wrapper)) add("ok", WRAPPERS[launch], wrapper);
      else add("fail", WRAPPERS[launch], `missing or non-executable ${wrapper}; run node scripts/install.mjs`);
    }
    if (cliLaunches.length) {
      if ((await probe.run("zsh", ["--version"])).code === 0) add("ok", "zsh", `found (${cliLaunches.join(", ")} launches use zsh)`);
      else add("fail", "zsh", `not found; ${cliLaunches.join(", ")} launch commands run through zsh`);
    }
    const listed = {};
    for (const launch of Object.keys(MODEL_LISTS).filter((item) => available[item])) {
      const { args, parse } = MODEL_LISTS[launch];
      const list = await probe.run(BINARIES[launch], args);
      listed[launch] = list.code === 0 ? parse(list.stdout) : null;
      if (!listed[launch]) add("warn", `${launch} models`, `${BINARIES[launch]} ${args.join(" ")} failed; sign in to ${BINARIES[launch]}`);
    }
    for (const model of models) {
      const label = `${model.role} ${model.isDefault ? "default" : "fallback"} ${model.id}`;
      if (model.launch === "native") {
        add("ok", label, "uses isolated host subagent (--brief / --record)");
        continue;
      }
      if (!available[model.launch]) continue;
      if (MODEL_LISTS[model.launch]) {
        const ids = listed[model.launch];
        if (!ids) continue;
        const command = `${BINARIES[model.launch]} ${MODEL_LISTS[model.launch].args.join(" ")}`;
        if (listedModel(model.launch, ids, model.cliModel)) add("ok", label, `${model.launch} model ${model.cliModel} is available`);
        else add(model.isDefault ? "fail" : "warn", label, `${model.launch} model ${model.cliModel} is not in ${command}; edit the config to a model you have`);
      } else {
        add("ok", label, `${BINARIES[model.launch]} found; ${model.launch} cannot list models, so availability is checked at first launch`);
      }
    }
  }

  const gh = await probe.run("gh", ["auth", "status"]);
  if (gh.code === 0) add("ok", "gh", "signed in");
  else add("warn", "gh", gh.code === "ENOENT" ? "gh is not installed; PR creation and fr gate bots need it" : "gh is not signed in; run gh auth login");

  const seenCommonDirs = new Map();
  for (const project of projects) {
    const label = `project ${project.id}`;
    if (!(await probe.exists(project.repoPath))) {
      add("warn", label, `repo path ${project.repoPath} does not exist; remove with 'fr project remove ${project.id}' or update with 'fr project update ${project.id} --repo <path>'`);
      continue;
    }
    const commonRes = await probe.run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: project.repoPath });
    if (commonRes.code !== 0) {
      add("warn", label, `${project.repoPath} is not a git repository`);
      continue;
    }
    const commonDir = commonRes.stdout.trim();
    if (seenCommonDirs.has(commonDir)) {
      add("warn", label, `shares repository with project '${seenCommonDirs.get(commonDir)}'; remove the duplicate with 'fr project remove ${project.id}'`);
      continue;
    }
    seenCommonDirs.set(commonDir, project.id);

    const hookRes = await probe.run("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"], { cwd: project.repoPath });
    const primaryHook = hookRes.code === 0 ? hookRes.stdout.trim() : null;
    const candidateHooks = new Set();
    if (primaryHook) {
      candidateHooks.add(primaryHook);
      const hooksDir = path.dirname(primaryHook);
      for (const entry of (await probe.list(hooksDir)) || []) {
        if (entry.endsWith(".sample") || entry.endsWith(".field-report-preserved")) continue;
        candidateHooks.add(path.join(hooksDir, entry));
      }
    }
    candidateHooks.add(path.join(commonDir, "hooks", "pre-commit"));
    candidateHooks.add(path.join(project.repoPath, ".husky", "pre-commit"));
    candidateHooks.add(path.join(project.repoPath, ".lefthook", "pre-commit"));
    for (const cfgName of ["lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".pre-commit-config.yaml"]) {
      candidateHooks.add(path.join(project.repoPath, cfgName));
    }

    let warnedHook = false;
    for (const hookFile of candidateHooks) {
      const hookBody = await probe.read(hookFile);
      if (!hookBody) continue;
      if (/field-report-(?:commit-gate|managed-pre-commit):/.test(hookBody)) {
        add("warn", label, `legacy Field Report git pre-commit hook still present at ${hookFile}; run fr init --host-hooks or node scripts/install.mjs to remove it`);
        warnedHook = true;
      } else if (/\bfr\b[^\n]*\bgate\s+(?:checkout|commit)\b/.test(hookBody)) {
        add("warn", label, `hook file ${hookFile} invokes 'fr gate checkout'/'fr gate commit' (removed in branch-keyed Field Report); edit ${hookFile} to remove that command`);
        warnedHook = true;
      }
    }
    if (!warnedHook) {
      add("ok", label, project.repoPath);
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
