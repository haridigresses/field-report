import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer } from "../src/server.mjs";
import { EXAMPLE_SEATS } from "./seats-config.mjs";

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function settingsServer() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-"));
  process.env.FIELD_REPORT_CONFIG = path.join(dir, "config.json");
  const port = await freePort();
  const server = createServer({ port, store: { root: dir } });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(`${url}/api/config`, { method: "POST", headers: { "content-type": "application/json", origin: url, ...headers }, body });
  return { server, url, post, file: process.env.FIELD_REPORT_CONFIG };
}

test("settings page shows the shipped defaults until a config is saved, then saves only valid configs", async () => {
  const { server, url, post, file } = await settingsServer();
  try {
    assert.equal((await fetch(`${url}/settings`)).status, 200);
    const initial = await (await fetch(`${url}/api/config`)).json();
    assert.equal(initial.exists, false);
    assert.deepEqual(initial.raw, JSON.parse(await readFile(EXAMPLE_SEATS, "utf8")));
    assert.deepEqual(initial.roles, ["correctness", "design", "intent", "first-use"]);
    assert.deepEqual(Object.keys(initial.purposes), [...initial.roles, "purpose"], "every seat, and the purpose model, has a description to show");

    assert.deepEqual(Object.keys(initial.placeholders), ["prompt", "output", "repo", "model", "diff", "sandbox"]);
    const config = { ...initial.raw, seats: { ...initial.raw.seats, design: ["gemini-4-neon"] } };
    const saved = await post(JSON.stringify(config));
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).exists, true);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);

    const broken = { ...config, seats: { ...config.seats, intent: [] } };
    const rejected = await post(JSON.stringify(broken));
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /seats\.intent must list at least one model id/);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config, "a rejected save leaves the file alone");
  } finally { server.close(); }
});

test("config saves come only from the settings page", async () => {
  const { server, url, post, file } = await settingsServer();
  try {
    await writeFile(file, await readFile(EXAMPLE_SEATS, "utf8"));
    const before = await readFile(file, "utf8");
    const body = before;
    assert.equal((await post(body, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post(body, { "content-type": "text/plain" })).status, 403);
    // fetch drops a custom Host header, so send the rebinding case by hand.
    const rebound = await new Promise((resolve, reject) => {
      const request = http.request(`${url}/api/config`, { method: "POST", headers: { host: "attacker.example", "content-type": "application/json" } }, (response) => { response.resume(); resolve(response.statusCode); });
      request.on("error", reject);
      request.end(body);
    });
    assert.equal(rebound, 403);
    const reboundRead = await new Promise((resolve, reject) => {
      const request = http.request(`${url}/api/config`, { headers: { host: "attacker.example" } }, (response) => { response.resume(); resolve(response.statusCode); });
      request.on("error", reject);
      request.end();
    });
    assert.equal(reboundRead, 403);
    assert.equal(await readFile(file, "utf8"), before);
  } finally { server.close(); }
});

test("saving writes through a symlinked config instead of replacing the link", async () => {
  const { symlink, lstat } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-link-"));
  const real = path.join(dir, "dotfiles-config.json");
  const link = path.join(dir, "config.json");
  await writeFile(real, await readFile(EXAMPLE_SEATS, "utf8"));
  await symlink(real, link);
  const { saveConfig } = await import("../src/seats.mjs");
  const example = JSON.parse(await readFile(EXAMPLE_SEATS, "utf8"));
  const raw = { ...example, seats: { ...example.seats, design: ["gemini-4-neon"] } };
  await saveConfig(raw, link);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(JSON.parse(await readFile(real, "utf8")).seats.design[0], "gemini-4-neon");
});

test("projects can be edited and removed from the settings page", async () => {
  const { createStore } = await import("../src/store.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-settings-projects-"));
  process.env.FIELD_REPORT_CONFIG = path.join(dir, "config.json");
  const store = createStore(path.join(dir, "state"));
  await store.saveProject({ id: "live", label: "Live", repoPath: dir });
  await store.saveProject({ id: "stale", label: "Stale", repoPath: path.join(dir, "gone") });
  await store.append("stale", "old", { type: "decision", text: "Old" });
  const port = await freePort();
  const server = createServer({ port, store });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${port}`;
  const post = (route, payload) => fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(payload) });
  try {
    const listed = (await (await fetch(`${url}/api/projects`)).json()).projects;
    assert.deepEqual(listed.map((project) => [project.id, project.repoExists]), [["live", true], ["stale", false]]);
    const updated = await post("/api/projects/update", { id: "live", baseBranch: "develop", todos: { service: "linear", reference: "ENG, label agent-todo" } });
    assert.equal(updated.status, 200);
    assert.deepEqual((await store.project("live")).todos, { service: "linear", reference: "ENG, label agent-todo" });
    assert.equal((await post("/api/projects/update", { id: "live", todos: { service: "af" } })).status, 400);
    await post("/api/projects/update", { id: "live", plans: { service: "ref", reference: "Engineering plans" } });
    assert.deepEqual((await store.project("live")).plans, { service: "ref", reference: "Engineering plans" });
    assert.equal((await post("/api/projects/update", { id: "live", plans: { service: "repo", reference: "x" } })).status, 400);
    assert.equal((await post("/api/projects/remove", { id: "stale" })).status, 200);
    await post("/api/projects/update", { id: "live", githubRepo: "" });
    assert.equal((await store.project("live")).githubRepo, null, "an emptied field clears the repo");
    assert.deepEqual((await store.projects()).map((project) => project.id), ["live"]);
    assert.deepEqual(await store.log("stale", "old"), []);
    assert.equal((await fetch(`${url}/api/projects/remove`, { method: "POST", headers: { "content-type": "text/plain", origin: url }, body: "{\"id\":\"live\"}" })).status, 403);
    const root = await fetch(`${url}/`, { redirect: "manual" });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/settings");
  } finally { server.close(); }
});
