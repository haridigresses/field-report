import { open } from "node:fs/promises";

// Hosts also submit their own notices as prompts. These are the tags seen
// opening them in real transcripts; anything else is kept, since dropping the
// developer's words costs more than keeping an unknown notice.
const HOST_NOTICE = /^<(?:task-notification|ci-monitor-event|system-reminder|local-command-stdout|command-name|bash-input)[\s>]/;
export const isHostNotice = (prompt) => HOST_NOTICE.test(prompt);

const TAIL_BYTES = 1024;
const WINDOW = 2 * 1024 * 1024;

const isPrompt = (entry) => {
  if (entry.type !== "user" || entry.isMeta || entry.isSidechain) return false;
  const content = entry.message?.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && !content.some((block) => block?.type === "tool_result");
};

// The end of the agent message the developer is replying to, read from a
// Claude Code transcript: the last assistant text since the previous prompt
// or compaction. A turn that ended on a tool call still has its last text.
export async function replyTail(transcriptPath) {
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
  for (const line of text.split("\n").reverse()) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === "system" && entry.subtype === "compact_boundary") return null;
    if (isPrompt(entry)) return null;
    if (entry.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content)) continue;
    const last = entry.message.content.filter((block) => block?.type === "text" && block.text?.trim()).at(-1);
    if (last) return last.text.length > TAIL_BYTES ? last.text.slice(-TAIL_BYTES) : last.text;
  }
  return null;
}
