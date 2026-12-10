import { open } from "node:fs/promises";

// Hosts also submit their own notices as prompts. These are the tags seen
// opening them in real transcripts; anything else is kept, since dropping the
// developer's words costs more than keeping an unknown notice.
const HOST_NOTICE = /^<(?:task-notification|ci-monitor-event|system-reminder|local-command-stdout|command-name|bash-input)[\s>]/;
export const isHostNotice = (prompt) => HOST_NOTICE.test(prompt);

const TAIL_CHARS = 1024;
const WINDOW = 2 * 1024 * 1024;

const texts = (blocks, type) => (Array.isArray(blocks) ? blocks.filter((block) => block?.type === type && typeof block.text === "string" && block.text.trim()).map((block) => block.text) : []);

// Each host's transcript line, read as one of: a prompt from the developer
// (with its text), the agent's text, or a compaction. Anything else is null.
const READERS = {
  // Claude Code: tool results come back as user entries, and subagents' as sidechains.
  claude(entry) {
    if (entry.type === "system" && entry.subtype === "compact_boundary") return { kind: "boundary" };
    if (entry.isSidechain) return null;
    const content = entry.message?.content;
    if (entry.type === "user" && !entry.isMeta) {
      if (typeof content === "string") return { kind: "prompt", text: content };
      if (Array.isArray(content) && !content.some((block) => block?.type === "tool_result")) return { kind: "prompt", text: texts(content, "text").join("\n") };
      return null;
    }
    if (entry.type === "assistant") return { kind: "agent", text: texts(content, "text").at(-1) };
    return null;
  },
  // Codex rollout files: the prompt is an event, the agent's words a response item.
  codex(entry) {
    if (entry.type === "compacted") return { kind: "boundary" };
    const payload = entry.payload || {};
    if (entry.type === "event_msg" && payload.type === "item_completed" && payload.item?.type === "UserMessage") return { kind: "prompt", text: texts(payload.item.content, "text").join("\n") };
    if (entry.type === "event_msg" && payload.type === "user_message") return { kind: "prompt", text: String(payload.message || "") };
    if (entry.type === "response_item" && payload.type === "message" && payload.role === "assistant") return { kind: "agent", text: texts(payload.content, "output_text").at(-1) };
    return null;
  },
  // Cursor agent transcripts: role and message.content; subagents write their own files.
  cursor(entry) {
    if (entry.role === "user") return { kind: "prompt", text: texts(entry.message?.content, "text").join("\n") };
    if (entry.role === "assistant") return { kind: "agent", text: texts(entry.message?.content, "text").at(-1) };
    return null;
  }
};

// Cursor wraps the developer's words in <user_query>.
const unwrap = (text) => text.replace(/^\s*<user_query>\s*|\s*<\/user_query>\s*$/g, "").trim();

// Hosts whose prompt hook names a transcript fr can read.
export const TRANSCRIPT_HOSTS = Object.keys(READERS);

// The end of the agent message the developer is replying to: the agent's
// last text since the previous prompt or compaction. A turn that ended on a
// tool call still has its last text. A host that writes the new prompt before
// running the hook has its copies of it skipped.
export async function replyTail(hostId, transcriptPath, prompt = "") {
  const read = READERS[hostId];
  if (!read) return null;
  const file = await open(transcriptPath, "r");
  let text;
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - WINDOW);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    text = buffer.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  } finally { await file.close(); }
  const sent = prompt.trim();
  for (const line of text.split("\n").reverse()) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const item = entry && typeof entry === "object" ? read(entry) : null;
    if (!item) continue;
    if (item.kind === "boundary") return null;
    if (item.kind === "prompt") {
      if (sent && unwrap(item.text) === sent) continue;
      return null;
    }
    if (item.text) return item.text.length > TAIL_CHARS ? item.text.slice(-TAIL_CHARS) : item.text;
  }
  return null;
}
