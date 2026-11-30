import { copyFile, constants, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { AGY_MANIFEST, addOurEntry, detectInstalledHosts, HOSTS, removeOurEntries, SKILL_NAMES } from "./hosts.mjs";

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

// Install does four things: fr in ~/.local/bin, skill links, one SessionStart
// entry per present host, and an example config if there is none. Every
// check runs before the first write, so a refusal changes nothing.
export async function install({ runtimeRoot, home, env, execPath = process.execPath, configFile }) {
  const present = new Set(await detectInstalledHosts(home, env));
  const binDir = path.join(home, ".local", "bin");
  const frBin = path.join(binDir, "fr");
  const links = [];
  for (const host of HOSTS.filter((item) => item.always || present.has(item.id))) {
    for (const name of SKILL_NAMES) {
      const link = path.join(home, host.skills, name);
      const current = await lstat(link).catch(() => null);
      if (current && !current.isSymbolicLink()) throw new Error(`Refusing to replace ${link}: it is a real ${current.isDirectory() ? "directory" : "file"}, not a link`);
      links.push(link);
    }
  }
  const hookFiles = [];
  for (const host of HOSTS.filter((item) => present.has(item.id))) {
    const file = path.join(home, host.hookFile);
    const root = await readJsonFile(file) ?? {};
    if (typeof root !== "object" || Array.isArray(root)) throw new Error(`${file} is not a JSON object`);
    hookFiles.push({ host, file, root });
  }

  const lines = [];
  for (const [name, script] of Object.entries(BINARIES)) {
    const file = path.join(binDir, name);
    await mkdir(binDir, { recursive: true });
    await writeFile(`${file}.next`, `#!/bin/sh\nexec ${JSON.stringify(execPath)} ${JSON.stringify(path.join(runtimeRoot, "bin", script))} "$@"\n`, { mode: 0o755 });
    await rename(`${file}.next`, file);
    lines.push(`wrote ${file}`);
  }
  for (const link of links) {
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(path.join(runtimeRoot, "skills", path.basename(link)), `${link}.next`);
    await rename(`${link}.next`, link);
  }
  lines.push(`linked ${SKILL_NAMES.length} skills into ${[...new Set(links.map((link) => path.dirname(link)))].join(", ")}`);
  for (const { host, file, root } of hookFiles) {
    await writeJsonFile(file, addOurEntry(root, host, frBin));
    if (host.manifest && !(await exists(path.join(home, host.manifest)))) await writeJsonFile(path.join(home, host.manifest), AGY_MANIFEST);
    lines.push(`added the ${host.id} SessionStart entry to ${file}`);
  }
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
  lines.push("Next: fr doctor");
  return lines;
}

// Uninstall removes what install added, found by marker: hook entries whose
// command is fr hook, skill links into this checkout, and the fr binaries.
// purge also removes state and config. Repositories are never touched.
export async function uninstall({ runtimeRoot, home, purge = false, stateRoot, configFile }) {
  const lines = [];
  const skillsRoot = path.join(runtimeRoot, "skills");
  for (const host of HOSTS) {
    const file = path.join(home, host.hookFile);
    let root;
    try { root = await readJsonFile(file); }
    catch (error) { lines.push(`skipped ${file}: ${error.message}`); continue; }
    if (root && removeOurEntries(root, host)) {
      await writeJsonFile(file, root);
      lines.push(`removed the ${host.id} SessionStart entry from ${file}`);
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
    // The agy plugin folder is ours alone; drop it once nothing else is in it.
    if (host.manifest && root && !Object.keys(root["field-report"] || {}).length && Object.keys(root).length <= 1) {
      await rm(file, { force: true });
      await rm(path.join(home, host.manifest), { force: true });
      await rmdir(skillsDir).catch(() => {});
      await rmdir(path.dirname(file)).catch(() => {});
    }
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
