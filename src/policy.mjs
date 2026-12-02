import { OPTIONAL_ROLES, REVIEW_ROLES } from "./seats.mjs";

const SCORE_KEYS = ["mergeReadiness", "structuralRisk", "implementationQuality", "evidenceConfidence", "outcomeConfidence"];

export { REVIEW_ROLES };

const short = (sha) => String(sha || "").slice(0, 12);

function strings(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) throw new Error(`Review ${label} must be a nonblank string array`);
  return [...value];
}

// The reviewer's envelope, checked and reduced to the fields Field Report
// keeps. Identity (brief, kind, role, target, model) comes from the brief.
export function validateReview(input, brief) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Review envelope must be an object");
  if (!["GO", "NO_GO"].includes(input.verdict)) throw new Error("Review verdict must be GO or NO_GO");
  for (const field of ["findings", "unresolved", "questions"]) if (!Array.isArray(input[field])) throw new Error(`Review ${field} must be a string array (empty is fine)`);
  const findings = strings(input.findings, "findings");
  const unresolved = strings(input.unresolved, "unresolved");
  const questions = strings(input.questions, "questions");
  // Every prior finding the brief delivered is accounted for, by ID, as
  // resolved or still present, so a GO can't silently drop one.
  const delivered = (brief.prior || []).map((finding) => finding.id);
  const resolved = strings(input.resolved, "resolved");
  const stillPresent = strings(input.stillPresent, "stillPresent");
  const named = [...resolved, ...stillPresent];
  const stray = named.find((id) => !delivered.includes(id));
  if (stray) throw new Error(`Review accounts for ${stray}, which its brief didn't deliver${delivered.length ? ` (${delivered.join(", ")}); list bare IDs such as ${delivered[0]}` : ""}`);
  if (new Set(named).size !== named.length) throw new Error("Review lists a prior finding as both resolved and still present, or twice");
  const missed = delivered.filter((id) => !named.includes(id));
  if (missed.length) throw new Error(`Review must account for every prior finding as resolved or stillPresent; missing ${missed.join(", ")}`);
  if (input.verdict === "NO_GO" && !(findings.length || unresolved.length || stillPresent.length)) throw new Error("NO_GO requires at least one finding, unresolved item or still-present prior finding");
  if (input.verdict === "GO" && (findings.length || unresolved.length || stillPresent.length)) throw new Error("GO cannot carry findings, unresolved items or still-present prior findings");
  if (!String(input.summary || "").trim()) throw new Error("Review requires a summary");
  for (const key of SCORE_KEYS) {
    const value = input.scores?.[key];
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error(`${key} must be an integer from 0 to 100`);
  }
  if (!String(input.simplerPath || "").trim()) throw new Error("simplerPath must explain alternatives considered and discarded, or state that none were found");
  // The model that ran: the recorder passes it in, else the brief's.
  // CRR takes any model, so it may go unnamed; an MRR seat needs its model.
  const model = String(input.model || brief.model || "").trim() || null;
  if (!model && brief.kind === "mrr") throw new Error("Review requires a model id; pass --model");
  return {
    type: "review", briefId: brief.id, kind: brief.kind, role: brief.role, model,
    head: brief.head, baseHead: brief.baseHead, ...(brief.tree ? { tree: brief.tree } : {}),
    verdict: input.verdict, findings, unresolved, ...(delivered.length ? { resolved, stillPresent } : {}), questions, summary: input.summary,
    scores: Object.fromEntries(SCORE_KEYS.map((key) => [key, input.scores[key]])),
    simplerPath: input.simplerPath
  };
}

const mrrReviews = (entries) => entries.filter((entry) => entry.type === "review" && entry.kind === "mrr");

// F-ids number the branch's MRR findings and unresolved items in record order.
export function findingLedger(entries) {
  const ledger = [];
  for (const review of mrrReviews(entries)) {
    for (const [category, items] of [["finding", review.findings], ["unresolved", review.unresolved]]) {
      for (const text of items || []) ledger.push({ id: `F${ledger.length + 1}`, category, text, role: review.role, head: review.head, briefId: review.briefId });
    }
  }
  return ledger;
}

// A seat's outstanding findings, across every review it recorded on the
// branch, whatever the history now holds: each review adds its new findings,
// and a rerun drops the IDs it resolved. Still-present IDs stay.
function outstanding(reviews, ledger) {
  const open = new Map();
  for (const review of reviews) {
    for (const id of review.resolved || []) open.delete(id);
    for (const finding of ledger.filter((item) => item.briefId === review.briefId)) open.set(finding.id, finding);
  }
  return [...open.values()];
}

// A seat's evidence is its reviewed commit nearest HEAD among HEAD and its
// ancestors back to the merge base; a review of an earlier head carries
// forward. Its findings are the branch's outstanding ones, so a rebase or
// amend can't drop them, and any the developer hasn't accepted block. (A
// reused branch name inherits them too, as "new work, new branch name"
// expects.)
export function seatStatus(entries, role, { target, ancestors, ledger = findingLedger(entries) }) {
  const heads = ancestors || new Map([[target.head, 0]]);
  const all = mrrReviews(entries).filter((review) => review.role === role);
  const acceptance = new Map(entries.filter((entry) => entry.type === "accept").map((entry) => [entry.findingId, entry]));
  const open = [];
  const accepted = [];
  for (const finding of outstanding(all, ledger)) {
    if (acceptance.has(finding.id)) accepted.push({ ...finding, acceptance: acceptance.get(finding.id) });
    else open.push(finding);
  }
  const mine = all.filter((review) => heads.has(review.head));
  if (!mine.length) return { role, state: "missing", head: all.at(-1)?.head ?? null, open, accepted };
  const head = mine.reduce((best, review) => (heads.get(review.head) < heads.get(best) ? review.head : best), mine[0].head);
  const onHead = mine.filter((review) => review.head === head);
  return { role, state: open.length ? "blocked" : "satisfied", head, carried: head !== target.head, review: onHead.at(-1), open, accepted };
}

// One review per seat per exact head: a second look at the same code would
// only be shopping for a GO.
export function assertSeatOpen(entries, role, head) {
  const done = mrrReviews(entries).find((review) => review.role === role && review.head === head);
  if (!done) return;
  const accept = done.verdict === "NO_GO" ? ", or record the user's acceptance of its findings with fr accept" : "";
  throw new Error(`${role} already reviewed this head (${done.verdict}); fix on a new head to rerun it${accept}`);
}

export function evaluateMrr({ target, entries, ancestors }) {
  const ledger = findingLedger(entries);
  const seats = Object.fromEntries(REVIEW_ROLES.map((role) => [role, seatStatus(entries, role, { target, ancestors, ledger })]));
  // A seat that runs only when asked for counts once it has run: its NO_GO
  // blocks like any other, but it never has to see HEAD.
  for (const role of OPTIONAL_ROLES) {
    const seat = seatStatus(entries, role, { target, ancestors, ledger });
    if (seat.state !== "missing") seats[role] = { ...seat, optional: true };
    else if (seat.open.length) seats[role] = { ...seat, state: "blocked", carried: true, optional: true };
  }
  const reasons = [];
  const notes = [];
  for (const seat of Object.values(seats)) {
    const open = seat.open.map((finding) => `${finding.id}: ${finding.text}`).join(" | ");
    if (seat.state === "missing") reasons.push(`missing ${seat.role} review${open ? `; its open findings carry over: ${open}` : ""}`);
    // Findings from a review that isn't the seat's evidence (rewritten away, or never seen by its GO).
    else if (seat.state === "blocked" && seat.review?.verdict !== "NO_GO") reasons.push(`${seat.role} has open findings from an earlier review; rerun this seat to account for them, or record the user's acceptance (fr accept): ${open}`);
    else if (seat.state === "blocked" && seat.carried) reasons.push(`${seat.role} NO_GO at ${short(seat.head)}; rerun this seat after the fix: ${open}`);
    else if (seat.state === "blocked") reasons.push(`${seat.role} NO_GO on this head; fix on a new head and rerun this seat, or record the user's acceptance (fr accept): ${open}`);
    else {
      for (const finding of seat.accepted) notes.push(`${seat.role} ${finding.id} accepted by ${finding.acceptance.actor}: ${finding.acceptance.reason}`);
    }
    // Unsettled product questions never block, but READY must not hide them.
    for (const question of seat.review?.questions || []) notes.push(`${seat.role} asks the user: ${question}`);
  }
  return { ready: reasons.length === 0, reasons, notes, seats };
}

// READY when every panel seat has reviewed HEAD, CARRIED when one relies on
// an earlier commit's review, BLOCKED otherwise. The developer's skip of the
// rerun, recorded for this HEAD, turns CARRIED into READY.
// Carried seats are named even when the gate is BLOCKED, so CARRIED isn't a
// surprise once the block is fixed.
export function gateVerdict(gate, reasons, skip = null) {
  const carried = Object.values(gate.seats).filter((seat) => seat.carried && !seat.optional && seat.state === "satisfied");
  if (reasons.length) return { word: "BLOCKED", carried };
  if (!carried.length) return { word: "READY", carried };
  return { word: skip ? "READY" : "CARRIED", carried, skip };
}

export function openReasons({ checkout, target }) {
  const reasons = [];
  if (checkout?.dirty) reasons.push("checkout has uncommitted changes");
  if (target?.head && checkout?.head !== target.head) reasons.push(`checkout HEAD ${short(checkout?.head) || "unknown"} does not match reviewed head ${short(target.head)}`);
  return reasons;
}

export const NO_GITHUB_CHECKS_REASON = "No GitHub checks observed; this is not evidence that CI ran";

export function botsReasons({ project, target, checkout, pr }) {
  const reasons = openReasons({ checkout, target });
  if (!pr) return [...reasons, "no open pull request"];
  if (pr.state !== "OPEN") reasons.push(`PR #${pr.number} is not open`);
  if (pr.headRefOid !== target.head) reasons.push("PR head does not match the reviewed exact head");
  if (pr.headRefName !== target.branch) reasons.push(`PR head branch ${pr.headRefName} does not match reviewed branch ${target.branch}`);
  if (pr.baseRefName !== project.baseBranch) reasons.push(`PR base ${pr.baseRefName} does not match configured base ${project.baseBranch}`);
  const accepted = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
  const checks = pr.statusCheckRollup || [];
  if (!checks.length) reasons.push(NO_GITHUB_CHECKS_REASON);
  if (checks.some((check) => check.conclusion && !accepted.has(check.conclusion))) reasons.push("GitHub checks include an unsuccessful conclusion");
  if (checks.some((check) => !check.conclusion && !accepted.has(check.state))) reasons.push("GitHub checks are incomplete or unsuccessful");
  // Threads that were never fetched are not evidence that none are open.
  if (!Array.isArray(pr.reviewThreads)) return [...reasons, "review threads were not checked"];
  const open = pr.reviewThreads.filter((thread) => !thread.resolved);
  if (open.length) reasons.push(`${open.length} unresolved review thread${open.length === 1 ? "" : "s"}; fix each or reply why not; resolve bot threads, and leave a person's thread for them to resolve: ${open.map(threadLabel).join(" | ")}`);
  return reasons;
}

function threadLabel(thread) {
  // Bot comments lead with badges and markup; keep the first readable words.
  const title = thread.body.replace(/<[^>]*>|!\[[^\]]*\]\([^)]*\)|[*_`#]/g, "").split("\n").map((line) => line.trim()).find(Boolean) || "";
  return `${thread.path}${thread.line ? `:${thread.line}` : ""} (${thread.author}) ${title.slice(0, 80)}`;
}
