import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isHostNotice, replyTail } from "../src/capture.mjs";

test("only the known host-notice tags are skipped; the developer's own markup is kept", () => {
  for (const text of ["<task-notification>\n<task-id>x", "<ci-monitor-event>", "<system-reminder>\nlinked", "<local-command-stdout>", "<command-name>/x</command-name>", "<bash-input>ls</bash-input>"]) assert.ok(isHostNotice(text), text);
  for (const text of ["<requirements>keep it small</requirements>", "<task-notifications are noisy", "<pasted_content id=\"a\">", "<!-- reply 3 --> yes", "yes, go"]) assert.ok(!isHostNotice(text), text);
});

const dir = await mkdtemp(path.join(os.tmpdir(), "fr-tail-"));
const write = async (rows) => { const file = path.join(dir, `${Math.random()}.jsonl`); await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n")); return file; };

test("the Claude reply tail stops at the previous prompt or a compaction, and skips subagents", async () => {
  const said = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  assert.equal(await replyTail("claude", await write([said("old answer"), { type: "user", message: { content: "next question" } }])), null, "no reply since the last prompt");
  assert.equal(await replyTail("claude", await write([said("before"), { type: "system", subtype: "compact_boundary" }])), null);
  assert.equal(await replyTail("claude", await write([said("main"), { ...said("from a subagent"), isSidechain: true }])), "main");
  assert.equal(await replyTail("claude", await write([said("first"), { type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "final" }] } }])), "final");
  assert.equal(await replyTail("claude", await write([said("Shall I?"), { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }])), "Shall I?", "a tool result is not a prompt");
});

test("the Codex reply tail reads the agent's last message, past one copy of the prompt being sent", async () => {
  const said = (text, phase = "final_answer") => ({ type: "response_item", payload: { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] } });
  const asked = (text) => ({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text }] } } });
  const turn = [asked("earlier"), said("Working on it.", "commentary"), { type: "response_item", payload: { type: "custom_tool_call", name: "exec" } }, said("Done. Ship it?"), { type: "event_msg", payload: { type: "task_complete" } }];
  assert.equal(await replyTail("codex", await write(turn), "yes"), "Done. Ship it?");
  assert.equal(await replyTail("codex", await write([...turn, asked("yes"), { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "yes" }] } }]), "yes"), "Done. Ship it?", "the prompt being sent, already written, is skipped");
  assert.equal(await replyTail("codex", await write([...turn, asked("yes"), { type: "event_msg", payload: { type: "user_message", message: "yes" } }]), "yes"), "Done. Ship it?", "every copy of it");
  assert.equal(await replyTail("codex", await write([...turn, asked("yes please")]), "yes"), null, "an earlier prompt ends the search, even one that starts the same");
  assert.equal(await replyTail("codex", await write([said("old"), { type: "compacted", payload: {} }]), "yes"), null);
});

test("the Cursor reply tail reads role and message content", async () => {
  const said = (text) => ({ role: "assistant", message: { content: [{ type: "text", text }] } });
  const asked = (text) => ({ role: "user", message: { content: [{ type: "text", text: `<user_query>\n${text}\n</user_query>` }] } });
  const rows = [asked("earlier"), said("Should removal delete history?"), { role: "assistant", message: { content: [{ type: "tool_use", name: "Shell" }] } }, { type: "turn_ended", status: "success" }];
  assert.equal(await replyTail("cursor", await write(rows), "no, keep it"), "Should removal delete history?");
  assert.equal(await replyTail("cursor", await write([...rows, asked("no, keep it")]), "no, keep it"), "Should removal delete history?");
  assert.equal(await replyTail("devin", await write(rows), "x"), null, "a host fr can't read gives no tail");
});
