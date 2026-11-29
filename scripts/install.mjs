#!/usr/bin/env node
import { chmod, copyFile, constants, mkdir, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installHostHooks } from "../src/host-hooks.mjs";
import {
  backupLegacyV2StateRoot,
  cleanupLegacyPreCommitHooks,
  detectInstalledHosts,
  ensureZshenvPath,
  linkSkills,
  removeLegacyHostRules,
  removeLegacyOnboardingFiles
} from "../src/install.mjs";
import { quote } from "../src/machines.mjs";
import { configPath } from "../src/seats.mjs";
import { createStore, defaultStateRoot } from "../src/store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = process.env.FIELD_REPORT_HOME || os.homedir();
const binDir = path.join(home, ".local", "bin");
const launchers = [
  ["fr", "fr.mjs"],
  ["fr-cursor-review", "fr-cursor-review.mjs"],
  ["fr-devin-review", "fr-devin-review.mjs"]
];

async function replace(file, writer) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.next`;
  await writer(temporary);
  await rename(temporary, file);
}

for (const [name, script] of launchers) {
  const target = path.join(binDir, name);
  const source = path.join(root, "bin", script);
  await chmod(source, 0o755).catch(() => {});
  await replace(target, (temporary) => writeFile(temporary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} "$@"\n`, { mode: 0o755 }));
}

const frBin = path.join(binDir, "fr");
const stateTarget = defaultStateRoot();
const v2Backup = await backupLegacyV2StateRoot(stateTarget);
const store = createStore(stateTarget);
const state = await store.init();
const installedHosts = await detectInstalledHosts(home);
const hooks = await installHostHooks({ frBin, repoRoot: root, home, installedHosts });
const skills = await linkSkills(root, home, { hosts: installedHosts });
const ruleCleanups = await removeLegacyHostRules(home);
const removedOnboarding = await removeLegacyOnboardingFiles(home);
const hookCleanups = await cleanupLegacyPreCommitHooks(await store.projects());
const zshenvRes = await ensureZshenvPath(home);

const seats = configPath();
let seatsNote = `Config kept: ${seats}`;
try {
  await mkdir(path.dirname(seats), { recursive: true });
  await copyFile(path.join(root, "config", "config.example.json"), seats, constants.COPYFILE_EXCL);
  seatsNote = `Config created from config/config.example.json: ${seats} (edit it to choose models)`;
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}

const notices = [
  `Installed launchers in ${binDir}: ${launchers.map(([name]) => name).join(", ")}`
];
if (v2Backup.moved) {
  notices.push(`NOTICE: Moved legacy v2 workstream state aside: ${v2Backup.from} -> ${v2Backup.to}`);
  if (v2Backup.copiedProjects.length) {
    notices.push(`NOTICE: Preserved ${v2Backup.copiedProjects.length} registered project(s) into ${state}: ${v2Backup.copiedProjects.join(", ")}`);
  }
  for (const skipped of v2Backup.skippedProjects) {
    notices.push(`NOTICE: Skipped v2 project ${skipped.id} (${skipped.reason})`);
  }
}
if (zshenvRes.modified) {
  for (const item of zshenvRes.addedLines) {
    notices.push(`MODIFIED ${zshenvRes.file}:${item.lineNumber}: ${item.text}`);
  }
}
for (const cleanup of ruleCleanups) {
  for (const snippet of cleanup.lines) {
    notices.push(`MODIFIED ${cleanup.file} (${cleanup.action}): ${snippet.replace(/\s+/g, " ").slice(0, 180)}`);
  }
}
for (const staleFile of removedOnboarding) {
  notices.push(`MODIFIED ${staleFile}: removed stale legacy onboarding file`);
}
for (const item of hookCleanups) {
  notices.push(`MODIFIED ${item.hook} (${item.projectId}): ${item.action}`);
}
const skippedNote = hooks.skipped.length ? ` (skipped absent hosts: ${hooks.skipped.join(", ")})` : "";
notices.push(
  `Host hooks configured (${hooks.installedHosts.length} installed host(s))${skippedNote}: ${hooks.modified.join(", ") || "none"}`,
  `Skill links (${skills.length}): ${skills.join(", ") || "none"}`,
  `Canonical state: ${state}`,
  seatsNote,
  "Next: fr doctor"
);

process.stdout.write(`${notices.join("\n")}\n`);
