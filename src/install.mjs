import { copyFile, constants, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createStore } from "./store.mjs";
import { AGY_MANIFEST, addOurEntry, detectInstalledHosts, HOSTS, removeOurEntries, RETIRED_SKILL_NAMES, SKILL_NAMES } from "./hosts.mjs";

const BINARIES = { fr: "fr.mjs", "fr-cursor-review": "fr-cursor-review.mjs" };

async function readJsonFile(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot parse ${file}: ${error.message}`);
  }
}

// Writes through a symlink and keeps the file's mode.
async function writeJsonFile(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  let target = file;
  let mode;
  try { target = await realpath(file); mode = (await stat(target)).mode & 0o777; } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = `${target}.${process.pid}.next`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : undefined);
  await rename(temporary, target);
}

const exists = (file) => lstat(file).then(() => true, () => false);

// A Field Report launcher execs this script from some checkout's bin/.
const isOurLauncher = (text, script) => new RegExp(`exec .*[/\\\\]bin[/\\\\]${script.replace(".", "\\.")}"? "\\$@"`).test(text);

// A skill link of ours points at <checkout>/skills/<name> in a checkout with bin/fr.mjs.
async function isOurSkillLink(link, name) {
  const target = path.resolve(path.dirname(link), await readlink(link));
  if (path.basename(target) !== name || path.basename(path.dirname(target)) !== "skills") return false;
  return exists(path.join(path.dirname(path.dirname(target)), "bin", "fr.mjs"));
}

// Removes now-empty folders from dir up to, and including, the host folder it sits in.
async function pruneEmpty(home, host, dir) {
  const roots = host.dirs.map((item) => path.join(home, item));
  let current = dir;
  while (roots.some((root) => current === root || current.startsWith(`${root}${path.sep}`))) {
    try { await rmdir(current); } catch { return; }
    current = path.dirname(current);
  }
}

// Install writes fr to ~/.local/bin, and for each present host links the
// skills and adds its hook entries (SessionStart, and prompt-submit where the
// host has it); it also writes an example config
// if there is none and creates the state folder.
// Every check runs before the first write, so a refusal changes nothing.
export async function install({ runtimeRoot, home, env, execPath = process.execPath, configFile, stateRoot }) {
  const present = new Set(await detectInstalledHosts(home, env));
  const hosts = HOSTS.filter((host) => present.has(host.id));
  const binDir = path.join(home, ".local", "bin");
  const frBin = path.join(binDir, "fr");
  for (const [name, script] of Object.entries(BINARIES)) {
    const file = path.join(binDir, name);
    const text = await readFile(file, "utf8").catch((error) => (error.code === "ENOENT" ? null : ""));
    if (text != null && !isOurLauncher(text, script)) throw new Error(`Refusing to replace ${file}: it is not a Field Report launcher`);
  }
  const links = [];
  for (const host of hosts) {
    for (const name of SKILL_NAMES) {
      const link = path.join(home, host.skills, name);
      const current = await lstat(link).catch(() => null);
      if (current && !current.isSymbolicLink()) throw new Error(`Refusing to replace ${link}: it is a real ${current.isDirectory() ? "directory" : "file"}, not a link`);
      if (current && !(await isOurSkillLink(link, name))) throw new Error(`Refusing to replace ${link}: it links to ${await readlink(link)}, not a Field Report checkout`);
      links.push(link);
    }
  }
  // Links of ours to skills Field Report no longer ships; anyone else's stay.
  const retired = [];
  for (const host of hosts) {
    for (const name of RETIRED_SKILL_NAMES) {
      const link = path.join(home, host.skills, name);
      if ((await lstat(link).catch(() => null))?.isSymbolicLink() && await isOurSkillLink(link, name)) retired.push(link);
    }
  }
  const hookFiles = [];
  for (const host of hosts) {
    const file = path.join(home, host.hookFile);
    const root = await readJsonFile(file) ?? {};
    if (typeof root !== "object" || Array.isArray(root)) throw new Error(`${file} is not a JSON object`);
    hookFiles.push({ host, file, root });
  }

  const lines = [];
  for (const [name, script] of Object.entries(BINARIES)) {
    const file = path.join(binDir, name);
    await mkdir(binDir, { recursive: true });
    await rm(`${file}.next`, { force: true });
    await writeFile(`${file}.next`, `#!/bin/sh\nexec ${JSON.stringify(execPath)} ${JSON.stringify(path.join(runtimeRoot, "bin", script))} "$@"\n`, { mode: 0o755 });
    await rename(`${file}.next`, file);
    lines.push(`wrote ${file}`);
  }
  for (const link of links) {
    await mkdir(path.dirname(link), { recursive: true });
    await rm(`${link}.next`, { force: true });
    await symlink(path.join(runtimeRoot, "skills", path.basename(link)), `${link}.next`);
    await rename(`${link}.next`, link);
  }
  for (const link of retired) { await rm(link); lines.push(`removed the retired skill link ${link}`); }
  if (links.length) lines.push(`linked ${SKILL_NAMES.length} skills into ${[...new Set(links.map((link) => path.dirname(link)))].join(", ")}`);
  for (const { host, file, root } of hookFiles) {
    await writeJsonFile(file, addOurEntry(root, host, frBin));
    if (host.manifest && !(await exists(path.join(home, host.manifest)))) await writeJsonFile(path.join(home, host.manifest), AGY_MANIFEST);
    lines.push(`added the ${host.id} ${Object.values(host.events).join(" and ")} entries to ${file}`);
    if (host.id === "codex") lines.push("  Codex runs a changed hook only after you trust it: open codex and approve it under /hooks.");
  }
  if (!hosts.length) lines.push(`no agent host found (${HOSTS.map((host) => host.binary).join(", ")}); no skills or hooks installed`);
  try {
    await mkdir(path.dirname(configFile), { recursive: true });
    await copyFile(path.join(runtimeRoot, "config", "config.example.json"), configFile, constants.COPYFILE_EXCL);
    lines.push(`wrote the example config to ${configFile}; edit it to choose reviewer models`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    lines.push(`kept the existing config at ${configFile}`);
  }
  const onPath = String(env.PATH || "").split(path.delimiter).some((dir) => dir && path.resolve(dir) === binDir);
  if (!onPath) lines.push(`${binDir} is not on PATH. Add this line to your shell profile:`, `  export PATH="${binDir}:$PATH"`);
  await createStore(stateRoot).init();
  lines.push(`state folder: ${stateRoot}`);
  lines.push(`Next: ${frBin} doctor`);
  return lines;
}

// Uninstall removes what install added, found by marker: hook entries whose
// command is fr hook session-start or prompt-submit, skill links into this checkout, and the
// fr binaries. Files and folders left empty by that go too, so nothing left
// behind makes a host look present. purge also removes state and config.
export async function uninstall({ runtimeRoot, home, purge = false, stateRoot, configFile }) {
  const lines = [];
  const skillsRoot = path.join(runtimeRoot, "skills");
  for (const host of HOSTS) {
    const file = path.join(home, host.hookFile);
    // A hook file that won't parse is skipped; the host's skill links still go.
    let root = null;
    try { root = await readJsonFile(file); }
    catch (error) { lines.push(`skipped ${file}: ${error.message}`); }
    const removed = root ? removeOurEntries(root, host) : 0;
    if (removed) {
      if (Object.keys(root).length) await writeJsonFile(file, root);
      else await rm(file);
      lines.push(`removed ${removed} hook entr${removed === 1 ? "y" : "ies"} from ${file}`);
    }
    const skillsDir = path.join(home, host.skills);
    for (const name of await readdir(skillsDir).catch(() => [])) {
      const link = path.join(skillsDir, name);
      const target = await readlink(link).catch(() => null);
      if (target && path.resolve(skillsDir, target).startsWith(`${skillsRoot}${path.sep}`)) {
        await rm(link);
        lines.push(`removed ${link}`);
      }
    }
    // The manifest goes with the plugin's hook file, when that is gone.
    if (host.manifest && !(await exists(file)) && (await readJsonFile(path.join(home, host.manifest)).catch(() => null))?.name === AGY_MANIFEST.name) {
      await rm(path.join(home, host.manifest));
    }
    await pruneEmpty(home, host, skillsDir);
    await pruneEmpty(home, host, path.dirname(file));
  }
  for (const [name, script] of Object.entries(BINARIES)) {
    const file = path.join(home, ".local", "bin", name);
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.includes(path.join(runtimeRoot, "bin", script))) { await rm(file); lines.push(`removed ${file}`); }
  }
  if (purge) {
    await rm(stateRoot, { recursive: true, force: true });
    await rm(configFile, { force: true });
    lines.push(`removed state ${stateRoot} and config ${configFile}`);
  } else lines.push(`kept state ${stateRoot} and config ${configFile} (--purge removes them)`);
  return lines;
}
