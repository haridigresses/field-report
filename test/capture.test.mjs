import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isHostNotice, replyTail } from "../src/capture.mjs";

test("host notices start with a tag; the developer's pastes and reply comments don't count as notices", () => {
  for (const text of ["<task-notification>\n<task-id>x", "<ci-monitor-event>", "<system-reminder>\nlinked", "<local-command-stdout>"]) assert.ok(isHostNotice(text), text);
  for (const text of ["<pasted_content id=\"a\">", "<!-- reply 3 --> yes", "< not a tag", "yes, go"]) assert.ok(!isHostNotice(text), text);
});

test("the reply tail stops at the previous prompt or a compaction", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fr-tail-"));
  const write = async (rows) => { const file = path.join(dir, `${Math.random()}.jsonl`); await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n")); return file; };
  const said = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  assert.equal(await replyTail(await write([said("old answer"), { type: "user", message: { content: "next question" } }])), null, "no reply since the last prompt");
  assert.equal(await replyTail(await write([said("before"), { type: "system", subtype: "compact_boundary" }])), null);
  assert.equal(await replyTail(await write([said("main"), { ...said("from a subagent"), isSidechain: true }])), "main");
  assert.equal(await replyTail(await write([said("first"), { type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "final" }] } }])), "final");
});
