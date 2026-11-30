function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tryParse(text) {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

function unfence(text) {
  const match = String(text).match(/```(?:json)?\s*([\s\S]*?)```/);
  return match ? match[1].trim() : "";
}

function parseObject(text) {
  const trimmed = String(text ?? "").trim();
  const value = tryParse(trimmed) ?? tryParse(unfence(trimmed));
  if (isObject(value)) return value;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const nested = tryParse(trimmed.slice(start, end + 1));
    if (isObject(nested)) return nested;
  }
  return undefined;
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
  const value = parseObject(text);
  if (!value) throw new Error("Review file must contain a JSON object");
  return value;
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
