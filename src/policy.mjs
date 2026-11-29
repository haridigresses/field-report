import { configSource, launchEntry, normalizeId, REVIEW_ROLES, seatFor } from "./seats.mjs";

const SHA = /^[0-9a-f]{40}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCORE_KEYS = ["mergeReadiness", "structuralRisk", "implementationQuality", "evidenceConfidence", "outcomeConfidence"];
const SIGNAL_VALUES = {
  necessity: ["necessary", "questionable_roi"],
  scopeDrift: ["none", "minor", "material"],
  contractIntegrity: ["sound", "mixed", "broken"],
  evidenceQuality: ["strong", "mixed", "weak"]
};

export const CRR_ROLE = "crr";
export { REVIEW_ROLES };

function assertScore(value, key) {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error(`${key} must be an integer from 0 to 100`);
}

export function seatModelsFor(item) {
  return Array.isArray(item?.seatModels) ? item.seatModels : null;
}

export function fitsSeat(model, brief) {
  const id = normalizeId(model);
  return Boolean(id && seatModelsFor(brief)?.includes(id));
}

export function reviewKind(kind) {
  return kind === "crr" || kind === "mrr" ? kind : null;
}

export function isMrrSeatReview(review) {
  return reviewKind(review?.kind) === "mrr" && REVIEW_ROLES.includes(review?.role);
}

export function identityKey(projectId, role) {
  if (!["coordinator", "owner"].includes(role)) throw new Error("Identity role must be coordinator or owner");
  const project = String(projectId || "").trim().toLowerCase();
  if (!project) throw new Error("Identity requires a project ID");
  return { key: `${project}/${role}`, fallback: `${project}/${role}-2` };
}

// CRR accepts any model (defaulting to "local", matching 1c0de7a / L6); MRR seats
// accept only models listed for that seat in config.json (R9).
export function seatingFor(role, model = null, route = null) {
  if (role === CRR_ROLE) {
    const raw = String(model || "local").trim();
    if (!raw) throw new Error("crr requires a model id");
    const norm = normalizeId(raw);
    let entry = null;
    try { entry = norm ? launchEntry(norm) : null; } catch {}
    const selected = norm || raw;
    const resolvedRoute = route || (entry && entry.launch !== "native" ? "cli" : "native");
    return {
      role: CRR_ROLE,
      intended: "local",
      model: selected,
      launch: entry?.launch || "native",
      cliModel: entry?.cliModel || raw,
      route: resolvedRoute
    };
  }
  const entries = seatFor(role).models;
  const seatModels = entries.map((entry) => entry.id);
  const selected = model ? normalizeId(model) : seatModels[0];
  if (!selected || !seatModels.includes(selected)) {
    throw new Error(`${model} is not a valid ${role} model (valid: ${seatModels.join(", ")}). Add it to seats.${role}.models in ${configSource()} to use it.`);
  }
  const entry = entries.find((item) => item.id === selected);
  const resolvedRoute = route || (entry?.launch === "native" ? "native" : "cli");
  return {
    role,
    intended: seatModels[0],
    seatModels,
    model: selected,
    launch: entry?.launch,
    cliModel: entry?.cliModel || selected,
    route: resolvedRoute
  };
}

export function validateReview(input, brief) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Review envelope must be an object");
  if (input.reviewComplete !== true || input.independent !== true) throw new Error("Review requires reviewComplete=true and independent=true");
  if (!["GO", "NO_GO"].includes(input.verdict)) throw new Error("Review verdict must be GO or NO_GO");
  const kind = reviewKind(input.kind);
  const role = input.role;
  if (!kind) throw new Error("Review kind must be crr or mrr");
  if (kind === "crr" && role !== CRR_ROLE) throw new Error("CRR must use role crr");
  if (kind === "mrr" && (!REVIEW_ROLES.includes(role) || (brief && role !== brief.role))) throw new Error("MRR must identify its exact review role");
  if (!UUID.test(input.runId || "") || (brief && input.runId !== brief.id)) throw new Error("Review must reference its exact Field Report runId");
  if (!String(input.branch || "").trim() || (brief && input.branch !== brief.branch)) throw new Error("Review branch must match its exact Field Report brief");
  if (!SHA.test(input.head || "") || !SHA.test(input.baseHead || "")) throw new Error("Review requires exact head and baseHead SHAs");
  if (kind === "crr" && !SHA.test(input.tree || "")) throw new Error("CRR requires the exact staged tree SHA");
  if (kind === "mrr" && input.tree != null) throw new Error("MRR must not include a staged tree");
  if (brief && (reviewKind(brief.kind) !== kind || brief.head !== input.head || brief.baseHead !== input.baseHead || (kind === "crr" && brief.tree !== input.tree))) {
    throw new Error("Review target does not match its brief");
  }

  let seatModels = null;
  let normalizedModel;
  if (kind === "crr") {
    const crrModel = normalizeId(input.model) || String(input.model || "").trim();
    if (!crrModel) throw new Error("Review requires a model id");
    const expected = normalizeId(brief?.model) || String(brief?.model || "").trim();
    if (expected && expected !== crrModel) throw new Error("Review model must match its brief");
    normalizedModel = crrModel;
  } else {
    normalizedModel = normalizeId(input.model);
    if (!normalizedModel) throw new Error("Review requires a valid normalized model id");
    if (brief?.model && normalizeId(brief.model) !== normalizedModel) throw new Error("Review model must match its brief");
    if (brief?.seatModels) {
      if (!fitsSeat(normalizedModel, brief)) throw new Error(`${role} review model ${normalizedModel} is not on its seat's valid list`);
      seatModels = [...seatModelsFor(brief)];
    }
  }
  if (!["native", "cli"].includes(input.route) || (brief && input.route !== brief.route)) throw new Error("Review route must match its brief");
  if (!Array.isArray(input.findings) || !input.findings.every((item) => typeof item === "string" && item.trim())) throw new Error("Review findings must be a nonblank string array");
  if (input.unresolved != null && (!Array.isArray(input.unresolved) || !input.unresolved.every((item) => typeof item === "string" && item.trim()))) throw new Error("Review unresolved must be a nonblank string array");
  const unresolved = Array.isArray(input.unresolved) ? input.unresolved : [];
  if (input.questions != null && (!Array.isArray(input.questions) || !input.questions.every((item) => typeof item === "string" && item.trim()))) throw new Error("Review questions must be a nonblank string array");
  if (input.verdict === "NO_GO" && !(input.findings.length || unresolved.length)) throw new Error("NO_GO requires at least one finding or unresolved item");
  if (input.verdict === "GO" && (input.findings.length || unresolved.length)) throw new Error("GO cannot carry findings or unresolved items");
  if (!String(input.summary || "").trim()) throw new Error("Review requires a summary");
  for (const key of SCORE_KEYS) assertScore(input.scores?.[key], key);
  for (const key of SCORE_KEYS) if (!String(input.scoreRationale?.[key] || "").trim()) throw new Error(`${key} requires explanatory rationale`);
  if (kind === "mrr") {
    for (const [key, values] of Object.entries(SIGNAL_VALUES)) if (!values.includes(input[key])) throw new Error(`${key} must be one of: ${values.join(", ")}`);
    if (!String(input.simplerPath || "").trim()) throw new Error("simplerPath must explain alternatives considered and discarded, or state that none were found");
  }

  const reviewerId = String(input.reviewerId || input.reviewerTaskId || `${input.route}:${normalizedModel}:${input.runId.slice(0, 8)}`).trim();
  if (!reviewerId) throw new Error("Review requires a reviewer ID");

  return {
    runId: input.runId,
    reviewerId,
    kind,
    role,
    branch: input.branch,
    head: input.head,
    baseHead: input.baseHead,
    ...(kind === "crr" ? { tree: input.tree } : {}),
    model: normalizedModel,
    route: input.route,
    ...(seatModels ? { seatModels } : {}),
    reviewComplete: true,
    independent: true,
    verdict: input.verdict,
    findings: [...input.findings],
    unresolved,
    ...(input.questions?.length ? { questions: [...input.questions] } : {}),
    summary: input.summary.trim(),
    scores: { ...input.scores },
    scoreRationale: { ...input.scoreRationale },
    ...(kind === "mrr"
      ? {
          necessity: input.necessity,
          scopeDrift: input.scopeDrift,
          contractIntegrity: input.contractIntegrity,
          evidenceQuality: input.evidenceQuality,
          simplerPath: input.simplerPath.trim()
        }
      : {})
  };
}

// Sequential F-ids across the branch's recorded MRR reviews. CRR findings never get IDs.
export function findingLedger(reviews) {
  const entries = [];
  let counter = 0;
  for (const review of reviews || []) {
    if (!isMrrSeatReview(review)) continue;
    for (const [category, items] of [["finding", review.findings], ["unresolved", review.unresolved]]) {
      for (const text of items || []) {
        counter += 1;
        entries.push({ id: `F${counter}`, category, text, role: review.role, head: review.head, runId: review.runId });
      }
    }
  }
  return entries;
}

const short = (sha) => String(sha || "").slice(0, 12);

// One CRR verdict per (baseHead, staged tree): prevents shopping for a GO on identical staged code.
export function assertCrrTreeOpen(reviews, target) {
  const done = (reviews || []).find((review) => (
    reviewKind(review?.kind) === "crr" &&
    review.tree === target.tree &&
    (!target.baseHead || review.baseHead === target.baseHead)
  ));
  if (!done) return;
  throw new Error(`crr already reviewed staged tree ${short(target.tree)} (${done.verdict}); stage a fix to review a new staged tree`);
}

export function evaluateCrrGate({ target, reviews }) {
  const matching = (reviews || []).filter((review) => reviewKind(review?.kind) === "crr" && review.role === CRR_ROLE && review.tree === target.tree && review.baseHead === target.baseHead);
  const latest = matching.length ? matching[matching.length - 1] : null;
  const reasons = [];
  if (!latest) {
    reasons.push(`missing crr review for staged tree ${short(target.tree)}`);
  } else if (latest.verdict !== "GO" || (latest.findings || []).length || (latest.unresolved || []).length) {
    const detail = (latest.findings || []).join(" | ");
    reasons.push(`crr ${latest.verdict} on staged tree ${short(target.tree)}${detail ? `: ${detail}` : ""}`);
  }
  return {
    ready: reasons.length === 0,
    kind: "crr",
    target,
    reasons,
    notes: [],
    review: latest,
    lanes: { [CRR_ROLE]: latest }
  };
}

// Each seat is decided by its reviewed commit nearest HEAD among HEAD and its
// ancestors. Earlier GOs carry forward; NO_GOs block until fixed on a new head
// and rerun for that seat, or accepted by the user.
export function seatStatus(reviews, role, { target, ancestors = null, dispositions = [], ledger = findingLedger(reviews) }) {
  const heads = ancestors || new Map([[target.head, 0]]);
  const mine = (reviews || []).filter((review) => isMrrSeatReview(review) && review.role === role && review.branch === target.branch && heads.has(review.head));
  if (!mine.length) return { role, state: "missing", open: [], accepted: [] };
  const head = mine.reduce((best, review) => (heads.get(review.head) < heads.get(best) ? review.head : best), mine[0].head);
  const onHead = mine.filter((review) => review.head === head);
  const acceptance = new Map(dispositions.map((item) => [item.findingId, item]));
  const open = [];
  const accepted = [];
  for (const review of onHead.filter((item) => item.verdict === "NO_GO")) {
    for (const finding of ledger.filter((item) => item.runId === review.runId)) {
      if (acceptance.has(finding.id)) accepted.push({ ...finding, disposition: acceptance.get(finding.id) });
      else open.push(finding);
    }
  }
  const behind = heads.get(head) || 0;
  return { role, state: open.length ? "blocked" : "satisfied", head, behind, carried: head !== target.head, review: onHead[onHead.length - 1], open, accepted };
}

// One review per seat per exact head: prevents shopping for a GO on identical code.
export function assertSeatOpen(reviews, { role, target }) {
  const done = (reviews || []).find((review) => isMrrSeatReview(review) && review.role === role && review.branch === target.branch && review.head === target.head);
  if (!done) return;
  const accept = done.verdict === "NO_GO" ? ", or record the user's acceptance of its findings with fr accept <F-id> --reason <text> --actor <who>" : "";
  throw new Error(`${role} already reviewed head ${short(target.head)} (${done.verdict}); fix on a new commit to rerun it${accept}`);
}

export function evaluateMrrGate({ target, reviews, dispositions = [], ancestors = null }) {
  const ledger = findingLedger(reviews);
  const seats = Object.fromEntries(REVIEW_ROLES.map((role) => [role, seatStatus(reviews, role, { target, ancestors, dispositions, ledger })]));
  const reasons = [];
  const notes = [];
  const questions = [];
  for (const seat of Object.values(seats)) {
    const open = seat.open.map((finding) => `${finding.id}: ${finding.text}`).join(" | ");
    if (seat.state === "missing") reasons.push(`missing ${seat.role} review`);
    else if (seat.state === "blocked" && seat.carried) reasons.push(`${seat.role} NO_GO at ${short(seat.head)}; rerun fr mrr --seat ${seat.role} after fixing: ${open}`);
    else if (seat.state === "blocked") reasons.push(`${seat.role} NO_GO on ${short(target.head)}; fix on a new commit and run fr mrr --seat ${seat.role}, or record user acceptance (fr accept): ${open}`);
    else {
      if (seat.carried) notes.push(`${seat.role}: ${seat.review.verdict} at ${short(seat.head)} carried (${seat.behind} unreviewed commit${seat.behind === 1 ? "" : "s"}: ${short(seat.head)}..${short(target.head)})`);
      for (const finding of seat.accepted) notes.push(`${seat.role} ${finding.id} accepted by ${finding.disposition.actor}: ${finding.disposition.reason}`);
    }
    // Unsettled product questions never block, but READY must not hide them.
    for (const question of seat.review?.questions || []) {
      questions.push({ role: seat.role, question });
      notes.push(`${seat.role} asks the user: ${question}`);
    }
  }
  // Light reviewer independence (C1, matching 1c0de7a:src/policy.mjs:221-222):
  // satisfied seats must carry distinct reviewer IDs.
  const satisfied = Object.values(seats).filter((seat) => seat.state === "satisfied").map((seat) => seat.review);
  const reviewerIds = satisfied.map((review) => review.reviewerId || review.reviewerTaskId).filter(Boolean);
  if (new Set(reviewerIds).size !== reviewerIds.length) {
    reasons.push("Review seats require distinct reviewer IDs");
  }
  const lanes = Object.fromEntries(REVIEW_ROLES.map((role) => [role, seats[role].review || null]));
  return {
    ready: reasons.length === 0,
    kind: "mrr",
    target,
    reasons,
    notes,
    questions,
    lanes,
    seats,
    ledger
  };
}

export function openReasons({ checkout, target } = {}) {
  const reasons = [];
  if (checkout?.dirty) reasons.push("checkout has uncommitted changes");
  if (target?.head && checkout?.head !== target.head) {
    reasons.push(`checkout HEAD ${short(checkout?.head)} does not match reviewed head ${short(target.head)}`);
  }
  return reasons;
}

export const NO_GITHUB_CHECKS_REASON = "No GitHub checks observed; this is not evidence that CI ran";

function threadLabel(thread) {
  const title = String(thread.body || "").replace(/<[^>]*>|!\[[^\]]*\]\([^)]*\)|[*_`#]/g, "").split("\n").map((line) => line.trim()).find(Boolean) || "";
  return `${thread.path}${thread.line ? `:${thread.line}` : ""} (${thread.author}) ${title.slice(0, 80)}`.trim();
}

export function botsReasons({ project, target, checkout, pr }) {
  const reasons = openReasons({ checkout, target });
  if (!pr) {
    reasons.push("no open pull request");
    return reasons;
  }
  if (pr.state !== "OPEN") reasons.push(`PR #${pr.number} is not open`);
  if (pr.headRefOid !== target.head) reasons.push(`PR head ${short(pr.headRefOid)} does not match reviewed head ${short(target.head)}`);
  if (pr.headRefName !== target.branch) reasons.push(`PR head branch ${pr.headRefName} does not match reviewed branch ${target.branch}`);
  if (pr.baseRefName !== (project.baseBranch || "main")) reasons.push(`PR base ${pr.baseRefName} does not match configured base ${project.baseBranch || "main"}`);

  const accepted = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
  const checks = pr.statusCheckRollup || [];
  if (!checks.length) reasons.push(NO_GITHUB_CHECKS_REASON);
  if (checks.some((check) => check.conclusion && !accepted.has(check.conclusion))) reasons.push("GitHub checks include an unsuccessful conclusion");
  if (checks.some((check) => !check.conclusion && !accepted.has(check.state))) reasons.push("GitHub checks are incomplete or unsuccessful");

  if (!Array.isArray(pr.reviewThreads)) {
    reasons.push("review threads were not checked");
    return reasons;
  }
  const open = pr.reviewThreads.filter((thread) => !thread.resolved);
  const isBotOnly = (thread) => (
    thread.botOnly === true ||
    (thread.botOnly === undefined && thread.openerType === "Bot" && !thread.hasHumanComment)
  );
  const botOpen = open.filter(isBotOnly);
  const humanAwaiting = open.filter((thread) => !isBotOnly(thread) && thread.viewerRepliedLast);
  const humanNeedsAction = open.filter((thread) => !isBotOnly(thread) && !thread.viewerRepliedLast);

  if (botOpen.length) {
    reasons.push(`${botOpen.length} unresolved bot thread${botOpen.length === 1 ? "" : "s"} (fix in code and resolve silently; post a short reply ONLY if declining): ${botOpen.map(threadLabel).join(" | ")}`);
  }
  if (humanNeedsAction.length) {
    reasons.push(`${humanNeedsAction.length} unresolved human thread${humanNeedsAction.length === 1 ? "" : "s"} (fix or reply once concisely, then leave for the reviewer to resolve): ${humanNeedsAction.map(threadLabel).join(" | ")}`);
  }
  if (humanAwaiting.length) {
    reasons.push(`${humanAwaiting.length} human thread${humanAwaiting.length === 1 ? "" : "s"} awaiting human resolution (already replied — do NOT comment again): ${humanAwaiting.map(threadLabel).join(" | ")}`);
  }
  return reasons;
}

export function readyLabel(gate) {
  if (!gate.ready) return "BLOCKED";
  const carried = Object.values(gate.seats || {}).filter((seat) => seat.carried).map((seat) => seat.role);
  return carried.length ? `READY (carried; not reviewed on this HEAD by: ${carried.join(", ")})` : "READY on this HEAD";
}
