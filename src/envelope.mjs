function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryParse(text) {
  try { return JSON.parse(text); }
  catch { return undefined; }
}



// Every balanced {...} span, skipping braces inside JSON strings.
function* braceSpans(text) {
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (char === "\\") index += 1;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) { yield text.slice(start, index + 1); break; }
    }
  }
}

// The reviewer's JSON object in whatever it printed: the whole text, else a
// fenced block (last first), else the last balanced object with the key
// (verdict for a review, statement for a purpose statement).
function parseObject(text, key) {
  const isEnvelope = (value) => isObject(value) && Object.hasOwn(value, key);
  const trimmed = String(text ?? "").trim();
  const whole = tryParse(trimmed);
  if (isObject(whole)) return whole;
  const fences = [...trimmed.matchAll(/```[\w-]*[ \t]*\n([\s\S]*?)```/g)].map((match) => tryParse(match[1].trim())).reverse();
  const fenced = fences.find(isEnvelope);
  if (fenced) return fenced;
  let found;
  for (const span of braceSpans(trimmed)) {
    const value = tryParse(span);
    if (isEnvelope(value)) found = value;
  }
  return found;
}

function stringList(value, field) {
  if (!Array.isArray(value)) throw new Error(`Review ${field} must be an array`);
  return value.map((item) => {
    if (typeof item === "string" && item.trim()) return item;
    if (isObject(item)) {
      const keys = Object.keys(item);
      if (keys.length === 1 && ["text", "finding", "summary"].includes(keys[0]) && typeof item[keys[0]] === "string" && item[keys[0]].trim()) return item[keys[0]];
    }
    throw new Error(`Review ${field} items must be nonblank strings or single-field text objects`);
  });
}

export function parseEnvelope(text) {
  const value = parseObject(text, "verdict");
  if (!value) throw new Error("Review file must contain a JSON object with verdict, findings, unresolved, questions, summary, scores and simplerPath");
  return value;
}

// The purpose model's statement: a string, or null when it is unchanged.
export function parsePurpose(text, brief) {
  const value = parseObject(text, "statement");
  if (!value) throw new Error("Purpose output must contain a JSON object with briefId and statement");
  if (value.briefId != null && value.briefId !== brief.id) throw new Error(`Purpose briefId ${JSON.stringify(value.briefId)} conflicts with brief ${brief.id}`);
  if (value.statement !== null && !(typeof value.statement === "string" && value.statement.trim())) throw new Error("Purpose statement must be text, or null when it is unchanged");
  return value.statement === null ? null : value.statement.trim();
}

// Identity echoed by the reviewer must match the brief it answers.
export function normalizeReview(input, brief) {
  if (!isObject(input)) return input;
  const next = { ...input };
  const identity = { briefId: brief.id, kind: brief.kind, role: brief.role, head: brief.head, baseHead: brief.baseHead, ...(brief.tree ? { tree: brief.tree } : {}) };
  for (const [key, value] of Object.entries(identity)) {
    if (next[key] != null && next[key] !== value) throw new Error(`Review ${key} ${JSON.stringify(next[key])} conflicts with brief ${brief.id} (${value})`);
  }
  for (const field of ["findings", "unresolved", "questions"]) if (Object.hasOwn(next, field)) next[field] = stringList(next[field], field);
  return next;
}
