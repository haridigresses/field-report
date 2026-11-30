#!/usr/bin/env node
// Removes what scripts/install.mjs added. --purge also removes state and config.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uninstall } from "../src/install.mjs";
import { configPath } from "../src/seats.mjs";
import { defaultStateRoot } from "../src/store.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const purge = process.argv.slice(2).includes("--purge");
try {
  const lines = await uninstall({ runtimeRoot, home: os.homedir(), purge, stateRoot: path.resolve(defaultStateRoot()), configFile: configPath() });
  process.stdout.write(`${lines.join("\n")}\n`);
} catch (error) {
  console.error(`uninstall: ${error.message}`);
  process.exitCode = 1;
}
