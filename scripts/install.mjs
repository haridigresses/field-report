#!/usr/bin/env node
// The one install routine. It touches only ~/.local/bin, host skill folders,
// host hook files and the Field Report config; never a repository.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { install } from "../src/install.mjs";
import { configPath } from "../src/seats.mjs";
import { defaultStateRoot } from "../src/store.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  const lines = await install({ runtimeRoot, home: os.homedir(), env: process.env, configFile: configPath(), stateRoot: path.resolve(defaultStateRoot()) });
  process.stdout.write(`${lines.join("\n")}\n`);
} catch (error) {
  console.error(`install: ${error.message}`);
  process.exitCode = 1;
}
