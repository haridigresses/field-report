import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer, modelSuggestions } from "../src/server.mjs";
import { saveSeatConfig } from "../src/seats.mjs";
import { createStore } from "../src/store.mjs";
import { EXAMPLE_SEATS } from "./support/seats.mjs";

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function settingsServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FIELD_REPORT_CONFIG = path.join(dir, "config.json");
  const port = await freePort();
  const server = createServer({ port, store: createStore(path.join(dir, "state")) });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(`${url}/api/config`, { method: "POST", headers: { "content-type": "application/json", origin: url, ...headers }, body });
  return { server, url, post, file: process.env.FIELD_REPORT_CONFIG, dir };
}

test("R14: / redirects 302 to /settings, and settings page saves only valid configs", async (t) => {
  const { server, url, post, file } = await settingsServer(t);
  try {
    const redirectRes = await fetch(`${url}/`, { redirect: "manual" });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get("location"), "/settings");
    assert.equal((await fetch(`${url}/settings`)).status, 200);
    assert.equal((await fetch(`${url}/api/state`)).status, 404);

    const initial = await (await fetch(`${url}/api/config`)).json();
    assert.equal(initial.exists, false);
    assert.deepEqual(initial.raw, JSON.parse(await readFile(EXAMPLE_SEATS, "utf8")));
    assert.deepEqual(initial.roles, ["correctness", "design", "intent"]);
    assert.deepEqual(initial.optionalRoles, ["crr"]);

    const config = { ...initial.raw, seats: { ...initial.raw.seats, design: { models: [{ id: "gemini-4-neon", launch: "agy", cliModel: "gemini-4-neon-high" }] } } };
    const saved = await post(JSON.stringify(config));
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);

    const broken = { ...config, seats: { ...config.seats, intent: { models: [] } } };
    const rejected = await post(JSON.stringify(broken));
    assert.equal(rejected.status, 400);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);
  } finally {
    server.close();
  }
});

test("config saves come only from the settings page (CSRF and DNS-rebinding blocked)", async (t) => {
  const { server, url, post, file } = await settingsServer(t);
  try {
    const body = await readFile(EXAMPLE_SEATS, "utf8");
    await writeFile(file, body);
    assert.equal((await post(body, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post(body, { "content-type": "text/plain" })).status, 403);
    const rebound = await new Promise((resolve, reject) => {
      const request = http.request(`${url}/api/config`, { method: "POST", headers: { host: "attacker.example", "content-type": "application/json" } }, (response) => { response.resume(); resolve(response.statusCode); });
      request.on("error", reject);
      request.end(body);
    });
    assert.equal(rebound, 403);
  } finally {
    server.close();
  }
});

test("saving writes through a symlinked config instead of replacing the link", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const real = path.join(dir, "dotfiles-config.json");
  const link = path.join(dir, "config.json");
  await writeFile(real, await readFile(EXAMPLE_SEATS, "utf8"));
  await symlink(real, link);
  const example = JSON.parse(await readFile(EXAMPLE_SEATS, "utf8"));
  const raw = { ...example, seats: { ...example.seats, design: { models: [{ id: "gemini-4-neon", launch: "cursor" }] } } };
  await saveSeatConfig(raw, link);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(JSON.parse(await readFile(real, "utf8")).seats.design.models[0].id, "gemini-4-neon");
});

test("R12: projects can be edited and removed from /settings, requiring withReviews and expectedBranches confirmation", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-projects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FIELD_REPORT_CONFIG = path.join(dir, "config.json");
  const store = createStore(path.join(dir, "state"));
  await store.saveProject({ id: "live", label: "Live", repoPath: dir });
  await store.saveProject({ id: "stale", label: "Stale", repoPath: path.join(dir, "gone") });
  await store.addDecision("stale", "feat/old", { text: "Keep this decision" });

  const port = await freePort();
  const server = createServer({ port, store });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${port}`;
  const post = (route, payload) => fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(payload) });
  try {
    const listed = (await (await fetch(`${url}/api/projects`)).json()).projects;
    assert.deepEqual(listed.map((p) => [p.id, p.repoExists, p.branches]), [["live", true, 0], ["stale", false, 1]]);

    const updated = await post("/api/projects/update", { id: "live", baseBranch: "develop", todos: { service: "linear", reference: "ENG" }, plans: { service: "ref", reference: "Plans" } });
    assert.equal(updated.status, 200);
    assert.deepEqual((await store.project("live")).todos, { service: "linear", reference: "ENG" });

    assert.equal((await post("/api/projects/remove", { id: "stale" })).status, 400, "without withReviews must fail");
    const countMismatch = await post("/api/projects/remove", { id: "stale", withReviews: true, expectedBranches: 0 });
    assert.equal(countMismatch.status, 400);
    assert.match((await countMismatch.json()).error, /now has 1 reviewed branches, not 0/);

    assert.equal((await post("/api/projects/remove", { id: "stale", withReviews: true, expectedBranches: 1 })).status, 200);
    assert.deepEqual((await store.projects()).map((p) => p.id), ["live"]);
  } finally {
    server.close();
  }
});

test("modelSuggestions combines Cursor, Agy, and Devin model lists with config", async () => {
  const probe = {
    run: async (cmd) => {
      if (cmd === "cursor-agent") return { code: 0, stdout: "Available models\n\ngrok-4.6-high - Grok\n" };
      if (cmd === "agy") return { code: 0, stdout: "gemini-4-neon\tGemini\n" };
      if (cmd === "devin") return { code: 0, stdout: JSON.stringify({ families: [{ slug: "swe-1.6", aliases: [], variants: [] }] }) };
      return { code: "ENOENT", stdout: "" };
    }
  };
  const config = { seats: { intent: { models: [{ id: "claude-fable-5-1", launch: "claude" }] } } };
  const result = await modelSuggestions({ probe, configs: [config] });
  assert.deepEqual(result.byLaunch.claude, [{ id: "claude-fable-5-1", cliModel: null }]);
  assert.deepEqual(result.byLaunch.cursor, [{ id: "grok-4.6", cliModel: "grok-4.6-high" }]);
  assert.deepEqual(result.byLaunch.agy, [{ id: "gemini-4-neon", cliModel: null }]);
  assert.deepEqual(result.byLaunch.devin, [{ id: "swe-1.6", cliModel: null }]);
});
