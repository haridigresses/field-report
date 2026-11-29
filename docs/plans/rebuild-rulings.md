# Field Report Core Rebuild Contract (`R1`–`R16`)

This document is the authoritative user contract for **PR 1 (Core Branch-Keyed Rebuild)** against `main` (`1c0de7a386e864e8bec1e9885c8596d2ef5dbc97`). The `/` Battlefield view (`5fe9ac3`) ships separately as **PR 2** after PR 1 lands.

---

## Process Rules (Non-Negotiable)

1. **Never write to the prompt store.** Only host prompt-submit hooks write there.
2. **One product or rule decision per question.** A terse `"go ahead"` approves only the single concrete question asked, never a bundled list. Any question raised by the builder subagent goes to the user verbatim; the parent session does not answer on the user's behalf.
3. **Quote exact `sha:file:line` verbatim** when citing `main` (`1c0de7a`) or earlier versions (`8f5ae8a`) — never paraphrase.
4. **Reviewer `NO_GO`s pushing for new policy go to the user as questions.** Never invent product policy to collect `GO`s.
5. **Do not install on the live machine until the user merges.** Run all tests, dogfood checks, and `main` `fr` CRR/MRR gates against temporary `FIELD_REPORT_STATE_ROOT` directories inside a dedicated git worktree.

---

## Locked Rulings (`R1`–`R16`)

1. **`R1` (Human authority, skip path & merge authority):** **"The user's word always rules"** is Rule #1 everywhere. Agents never skip FR on their own or infer a skip from casual/urgent phrasing. When the user explicitly says to skip FR, the agent opens a **normal PR** (`gh pr create` — **no `--draft` requirement**, no `fr waive` command), and `fr status` (and PR 2's Battlefield UI) displays **`no MRR`**. Agents never auto-open a PR and never merge a PR unless the user explicitly says to merge it (when the user says merge it, merge it).
2. **`R2` (Option A — No `gh` wrapper, no `PreToolUse` hooks, no git hooks):** Delete `bin/fr-gh.mjs`, all `PreToolUse` / `beforeShellExecution` / `beforeMCPExecution` hooks, `detectShellHarnessViolation`, and `.git/hooks/pre-commit` (`src/hooks.mjs`). Only passive, non-blocking session-start/compaction and prompt-submit hooks exist, and every hook **always exits `0`** (even on internal errors) so a hook can never block tool execution.
3. **`R3` (One loading mechanism per host — all 5 hosts use hooks, zero static rule files):** All 5 installed local hosts (`Codex 0.153.4`, `Claude Code 2.1.330`, `Cursor 2026.11.19`, `Antigravity hub-2.35.2`, `Devin 3000.15.14`) use **hook-based `SessionStart` + prompt capture** plus native skill symlinks (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`). Do **not** write static global rule blocks (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.cursor/rules/field-report.mdc`, `~/.gemini/config/plugins/field-report/rules/AGENTS.md`, or `host-onboarding.md`); on post-merge install, remove any legacy FR marker block from `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` while leaving all other user content untouched. Skill YAML `description` fields explicitly name `Field Report`, `BRR`, `MRR`, `TRR`, and `CRR` (including audits and architecture reviews).
4. **`R4` (`~/.zshenv` `PATH` setup on install; never edit `.zshrc`/`.bashrc` aliases):** On `scripts/install.mjs` / `fr init`:
   - Ensure `~/.local/bin` (and `/opt/homebrew/bin` on macOS if present) are on `PATH` in `~/.zshenv` so non-interactive GUI agent shells (`Antigravity`, `Cursor`) resolve `fr` and `gh`, and **print loudly to stdout** every file and line modified.
   - **Never modify `.zshrc`, `.zprofile`, `.bashrc`, or `.bash_profile` aliases.** At most, `fr doctor` warns read-only if a shell rc file contains `claude ... --system-prompt-file` (without `--append-system-prompt-file`) or if Codex hooks in `~/.codex/hooks.json` lack a matching `trusted_hash` in `~/.codex/config.toml`.
   - On post-merge install, if `~/.local/state/field-report` contains v2 workstream state, move it aside to `~/.local/state/field-report-v2-backup-<YYYYMMDD>` with a loud stdout notice (hard cut, no migration code).
5. **`R5` (CRR — behavioral + recorded staged-tree tool, never blocks `fr gate open`):** Keep CRR aligned with `8f5ae8a:docs/fr-workflow.md:20,32` (*`"Before you run git commit on a commit you intend to keep, stop and run CRR against the exact staged tree... WIP or amend commits are owner judgment."`* and *`"Durable findings live on MRR reviews until the owner addresses them. CRR findings do not."`*) and `1c0de7a:docs/fr-workflow.md:32` (*`"CRR findings never block MRR."`*). `fr crr` reviews the staged diff (one verdict per staged tree, no shopping), records scores/findings for `fr status` / `fr gate crr`, and never blocks `fr gate open`.
6. **`R6` (`fr decide` provenance & prompt-store boundary):**
   - On `main` (`1c0de7a:bin/fr.mjs:155,340`), `fr decide` wrote `User decision: ${text}` and rendered `User decisions. These are settled product choices; do not re-litigate them:`.
   - In the rebuild, `fr decide "<exact user quote>"` stores branch decisions, and review briefs label them explicitly as **recorded by the agent** (*`"Decisions recorded by the agent (fr decide — agent-transcribed; verify against hook-captured user prompts when present):"`*).
   - `SKILL.md` and `docs/fr-workflow.md` instruct agents: **quote the user's words verbatim when running `fr decide` — never paraphrase or summarize.**
   - **Only hook-captured prompts count as verbatim user words, and no deterministic gate ever reads the prompt store or `fr decide` as permission.**
7. **`R7` (Reviewer `questions`):** Keep `1c0de7a:src/policy.mjs:217` (*`"// Unsettled product questions never block, but READY must not hide them."`*). `fr mrr` and `fr gate open` print `questions` prominently; the skill instructs the agent to ask the user before acting on unsettled product choices and quote the user's answer via `fr decide` (while prompt-submit hooks capture the user's chat reply).
8. **`R8` (Binary-verified prompt capture & session ID resolution across all 5 hosts):**
   - Only prompt-submit hooks write to the prompt store (`14`-day retention under lock). Ignore Codex subagent prompt events (`payload.agent_id` present) so delegated subagent prompts are never recorded as user words, and deduplicate consecutive identical `(conversationId, lastUserInput)` steps on Antigravity `PreInvocation`.
   - Resolve the active session ID for `intent` in this exact verified order: explicit `--session <id>`, `FR_SESSION_ID` (exported via `CLAUDE_ENV_FILE` on Claude `SessionStart` and `"env"` on Cursor `sessionStart`), `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CURSOR_CONVERSATION_ID`, `ANTIGRAVITY_CONVERSATION_ID` (Devin CLI exports no session env var in `exec` children, so `SessionStart` prints `--session <session_id>` in the injected banner).
   - If no session ID is present or no prompts were captured for that session, `intent` never throws — it notes the limitation and reviews against commit messages, `--notes`, `fr decide` entries, and `--brr` plan docs (noting when prompts are present that one session may span multiple branches).
9. **`R9` (How seats & CRR run):** Any seat (`correctness`, `design`, `intent`, or `crr`) may run either via CLI (`fr mrr` / `fr crr`, falling back down a seat's configured list **only** on CLI start/auth failure, never on timeout, malformed output, or `NO_GO`) or via fresh subagent (`--brief` / `--record`), provided the model is on that seat's configured list in `config.json` (accepting that a forged record is possible; build no anti-forgery machinery against `--brief`/`--record`).
10. **`R10` (Docs & skill edited from `main`, preserving canonical rules):** Edit `README.md`, `docs/fr-workflow.md`, and `skills/field-report/SKILL.md` starting directly from `main` (`1c0de7a`), preserving:
    - *`"The user's word always rules."`* (`1c0de7a:docs/fr-workflow.md:29`)
    - *`"Preserve user merge authority. Do not auto-open a pull request. After the pre-CI MRR gate is READY, the owner may open a PR or the user may."`* (`1c0de7a:docs/fr-workflow.md:14`, updated to add: merge only if the user explicitly asks)
    - Concrete-scenario rule before behavior-changing fixes (`1c0de7a:docs/fr-workflow.md:11`)
    - Borderline-CI single-seat consult (`1c0de7a:docs/fr-workflow.md:63`)
    - Calm PR review-thread handling + never dismissing failing CI checks as "pre-existing baseline" without reading every failing job's log (`gh run view <run-id> --log-failed`)
    - Updated `## What not to rebuild` section below.
11. **`R11` (`--next` sticky note — DROPPED):**
    - On `main`:
      - `1c0de7a:docs/fr-workflow.md:90`: *`"Keep a one-line next action with \`fr update <id> --next\`. Update it when you stop or the next step changes. It is a sticky note, not a todo ledger. The project's todo service holds the todos."`*
      - `1c0de7a:docs/fr-workflow.md:108`: *`"A one-line \`--next\` sticky note is allowed."`*
    - **User ruling:** **`drop`** — omit `--next` cleanly across CLI, store, skills, and `"What not to rebuild"`.
12. **`R12` (`fr project remove` flag rename):** On `main` (`1c0de7a:bin/fr.mjs:285`), `fr project remove <id>` preserves stored records unless `--with-workstreams` is passed (*`"{ withWorkstreams: flags[\"with-workstreams\"] === true }"`*). Keep that non-destructive default and **rename** the flag from `--with-workstreams` to `--with-reviews` (since workstreams are gone).
13. **`R13` (`buildUserContract` scoping):** Prompt/session lookup runs **only** for the `intent` seat, never affecting `correctness`, `design`, or `crr`.
14. **`R14` (Two-PR split — Core PR 1 first, Battlefield PR 2 second):**
    - **PR 1 (this branch):** Core branch-keyed rebuild + `/settings` config/projects UI (`/` redirects to `/settings` in PR 1; `/settings` edits config and projects only). `fr status` prints `MRR: no MRR` when no MRR has run on the branch.
    - **PR 2 (follow-up after PR 1):** Read-only `/` Battlefield view (`src/collect.mjs`, `public/index.html`, `public/app.js`, `/api/state`, `POST /api/refresh`), showing `no MRR` for skipped PRs.
15. **`R15` (Verification, worktree isolation, saved raw cold audit & `main` `fr` MRR):**
    1. Build inside a dedicated git worktree (`/tmp/field-report-pr1-rebuild`) so `/Users/graphy/repos/field-report` (which backs live `~/.local/bin/fr`) stays untouched on `main` (`1c0de7a`). Commit this confirmed file as `docs/plans/rebuild-rulings.md` in **commit #1** of the new branch off `main` (`1c0de7a`).
    2. Implement PR 1 in subsequent commits; pass `npm test` + smoke-test the new `bin/fr.mjs` against an isolated temp `FIELD_REPORT_STATE_ROOT`.
    3. Run a **cold audit on a non-Gemini model** (fresh `codex` or `claude` CLI run) given `main` (`1c0de7a`), `docs/plans/rebuild-rulings.md`, and `git diff main..HEAD`, asking only: *"Is there anything here the user didn't approve in `rebuild-rulings.md`, or anything from `main` dropped without an explicit ruling?"* **Save the auditor's complete raw unedited output to `/Users/graphy/.gemini/antigravity/brain/52bcec9e-a651-4ae0-ac74-01875c812708/scratch/cold-audit-raw.txt` and report that exact file path so the user can read it directly.**
    4. Run CRR and full 3-seat MRR using `main`'s `/Users/graphy/.local/bin/fr` against an isolated `FIELD_REPORT_STATE_ROOT` temp directory with workstream `--outcome "Implement docs/plans/rebuild-rulings.md R1-R16"` so `main`'s `fr gate open` reads `READY` without touching `~/.local/state/field-report`.
    5. Do **not** close PRs #50/#51 or open the replacement PR until the user reviews the cold-audit file and gives the go-ahead. Do **not** install on the live machine until merged.
16. **`R16` (Builder execution model):** Execute in a fresh builder subagent dispatched **only** with the starter prompt + `rebuild-rulings.md` (shown to the user before dispatch). Forward any builder questions to the user verbatim.

---

## Binary-Verified Per-Host Loading & Session Table (`R3` & `R8`)

All 5 local hosts get skill symlinks (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`) + passive hooks only (**zero** static global rule files):

| Host (Verified Version) | Hook Config File | Session-Start / Compaction Hook | Prompt-Submit Hook & Stdin Fields | Verified Child Shell Session Env Var(s) | Non-FR Repo Cost |
| --- | --- | --- | --- | --- | --- |
| **Codex** (`0.153.4`) | `~/.codex/hooks.json` *(note: `fr doctor` checks `~/.codex/config.toml` `[hooks.state]` `trusted_hash`)* | `SessionStart` (`matcher: "startup\|clear\|compact"`) | `UserPromptSubmit` (`session_id`, `cwd`, `prompt`; skip when `agent_id` set) | `CODEX_THREAD_ID`, `CODEX_SESSION_ID` | **0 tokens** (`{}`) |
| **Claude Code** (`2.1.330`) | `~/.claude/settings.json` | `SessionStart` + `PreCompact` (writes `export FR_SESSION_ID=...` to `CLAUDE_ENV_FILE`) | `UserPromptSubmit` (`session_id`, `cwd`, `prompt`) | `FR_SESSION_ID` (via `CLAUDE_ENV_FILE`), `CLAUDE_CODE_SESSION_ID` | **0 tokens** (`{}`) |
| **Cursor** (`2026.11.19`) | `~/.cursor/hooks.json` (`version: 1`) | `sessionStart` + `preCompact` (returns `additional_context` + `env.FR_SESSION_ID`) | `beforeSubmitPrompt` (`conversation_id`, `workspace_roots`, `prompt`) | `CURSOR_CONVERSATION_ID`, `FR_SESSION_ID` | **0 tokens** (`{}`) |
| **Antigravity** (`hub-2.35.2`) | `~/.gemini/config/plugins/field-report/hooks.json` | `SessionStart` (`injectSteps` JSON) | `PreInvocation` (`conversationId`, `cwd`/`workspacePaths`, `lastUserInput`, deduped per turn) | `ANTIGRAVITY_CONVERSATION_ID` | **0 tokens** (`{}`) |
| **Devin CLI** (`3000.15.14`) | `~/.config/devin/config.json` | `SessionStart` + `PostCompaction` (prints `--session <session_id>` in banner) | `UserPromptSubmit` (`session_id`, `cwd`, `prompt`) | None in `exec` child env (`--session <id>` in banner) | **0 tokens** (`{}`) |

---

## Updated `## What not to rebuild` Diff Against `1c0de7a:docs/fr-workflow.md:104-112` (`R10` / `R11`)

```diff
 ## What not to rebuild
 
 These are swings this program already made. Do not take them again.
 
-- Do not grow Field Report back into a portfolio OS: session aliases, `fr catchup` / heartbeat / watch, checkpoints, holds, `fr commit`, in-repo snapshots, or a second issue tracker. A one-line `--next` sticky note is allowed. The project's todo service owns todos. GitHub owns PRs. This repository's `merge-ready-review.md` owns merge quality.
-- Do not put a review panel in the git hook, wrap `git commit`, or answer a skipped panel by closing "bypass" paths. That path produced a week of identity-hardening commits and `--no-verify` pressure. The hook stays a branch-binding check.
+- Do not grow Field Report back into a portfolio OS: session aliases, `fr catchup` / heartbeat / watch, checkpoints, holds, `fr commit`, in-repo snapshots, or a second issue tracker. Any UI view of repository/PR/review state stays read-only, and `/settings` edits config and projects only. The project's todo service owns todos. GitHub owns PRs. This repository's `merge-ready-review.md` owns merge quality.
+- Do not put a review panel in the git hook, wrap `git commit` or `gh`, add `PreToolUse` blocking hooks, or answer a skipped panel by closing "bypass" paths. That path produced identity-hardening commits, `--no-verify` pressure, and human-terminal headlocks. There is no git `pre-commit` hook and no per-branch registration. Never write a rule or gate that overrides an explicit instruction from the user, and never write to the prompt store outside prompt-submit hooks.
 - Do not collapse MRR into a generic family panel, and do not add mini-review eligibility to skip a persona. Named seats, one deciding review per seat. The config never drops a seat. Do not restore a provider-fail command, named backup menus, or 2-of-3.
-- Do not strip scores, exact-head evidence, fresh-context workers, user-held product decisions, MRR scope beyond the claim, or adversarial stance. Each of those was deleted in a simplify and had to be restored. Do not put a live GitHub round-trip inside ordinary MRR target derivation. Do not hide scores when a gate is blocked. Do not restore schema v1 migrate.
-- Do not hand-rewrite reviewer output to fix schema, turn pass into GO, remove limitations, or replace delegation IDs. Supported formatting is handled by the recorder; resume the same reviewer for corrections that require judgment. Do not restore `claude-aws`, Fable plan-mode, or unrestricted `Bash(git *)`.
+- Do not strip scores, exact-head evidence, fresh-context workers, user-held product decisions, MRR scope across the full branch diff, or adversarial stance. Each of those was deleted in a simplify and had to be restored. Do not put a live GitHub round-trip inside ordinary MRR target derivation. Do not hide scores when a gate is blocked. Do not restore schema v1/v2 migrations, court, job occupancy, cross-head finding reconciliation, waivers, or `fr question`.
+- Do not hand-rewrite reviewer output to fix schema, turn pass into GO, remove limitations, or replace brief IDs. Supported formatting is handled by the recorder; resume the same reviewer for corrections that require judgment. Do not restore `claude-aws`, Fable plan-mode, or unrestricted `Bash(git *)`.
```

---

## `F1` Approved Commit Ledger for PR 1 (Core Rebuild)

- **`9589b15`:** Keep `(project, branch, head)` store, parallel seat runner + `--brief`/`--record`, prompt store (`src/prompts.mjs`), `agy` & `devin` seat launchers, and `/settings` UI (`/` redirects to `/settings` in PR 1). **Drop** `bin/fr-gh.mjs` and `PreToolUse` hooks; **replace** rewritten docs/skills with edits starting from `main` (`1c0de7a`).
- **`54948d7`:** Keep `ZDOTDIR` hermetic tests, corrupt-JSONL fail-closed, Devin parent config scan stop at `$HOME`, 14-day prompt retention under lock, and required `--actor` on `fr accept`. **Drop** `bin/fr-gh.mjs`, `PreToolUse` hooks, and the `launch: "native"` lock on `--brief`/`--record`.
- **`7ef68d5`:** Keep `intent` limitation fallback when no prompts were captured and multi-branch session note. **Drop** `bin/fr-gh.mjs` and `PreToolUse` parts.
- **`f747ac7`:** Keep `git rev-list baseHead..head` carried-`GO` ancestry bound. **Drop** `PreToolUse` and shell parser.
- **`4be17e4`:** Keep `strict: true` unreadable `projects/*.json` error propagation. **Drop** shell parser.
- **`9cf27c7` + `099f6f2` + `1aab946`:** Keep git remote slug helpers and idempotent `--brief` retry on same `(role, head)`. **Drop** `PreToolUse` / `beforeMCPExecution` gates.
- **`dc561ec`:** **Drop** `bin/fr-gh.mjs` and strict session/BRR crashes (use non-throwing limitation note per `R8`).
- **`49f3fee`:** Keep tightened model fallback (start/auth failure only), read-only 5-host `fr doctor` audit (checking `R3` table + `R4` `PATH`/alias/Codex-trust warnings), and loud `~/.zshenv` `PATH` setup (`R4`). **Drop** `.zshrc`/`.bashrc` rewriting, `pre-commit` CRR hook, `rules/AGENTS.md`, and `bin/fr-gh.mjs`.
- **`19765e1`:** **Drop** `detectShellHarnessViolation`, merge blocks, and `"Never waive..."`; **keep** the `SKILL.md` / `docs/fr-workflow.md` rule never to dismiss red CI as baseline without reading `gh run view --log-failed`.
- **`5fe9ac3` (Battlefield UI):** **Defer to PR 2** after PR 1 merges.

---

## Round 2 Cold-Audit & MRR Resolutions (Confirmed by User)

Everything below remains strictly subject to **`R1` ("The user's word always rules" — explicit user instructions override any behavioral default)**.

### Locked Fixes (`L1`–`L8`)
- **`L1` (Old `.git/hooks/pre-commit` cleanup on install — Audit §1):** Post-merge install (`scripts/install.mjs` / `fr init --host-hooks`) removes FR-managed `.git/hooks/pre-commit` files in registered repositories and restores `.field-report-preserved` if present (`1c0de7a:src/hooks.mjs:69`), printing loudly what changed. Do **not** add an exit-0 `gate checkout` / `gate commit` stub in `bin/fr.mjs` (git worktrees share the common hooks directory).
- **`L2` (Preserve `projects/*.json` across v2 state cutover — Audit §3.7 & `correctness` Q1):** When moving a v2 `~/.local/state/field-report` directory aside to `~/.local/state/field-report-v2-backup-<YYYYMMDD>`, copy existing `projects/*.json` whose `repoPath` exists on disk into the fresh state root (deduping duplicate `repoPath` / common git dir entries per `C2`) with a loud stdout notice.
- **`L3` (Host hooks only for installed hosts + stale `host-onboarding.md` cleanup — `intent` Q1–Q3):**
  - Only write host hook configs (`~/.codex/hooks.json`, `~/.cursor/hooks.json`, `~/.config/devin/config.json`, `~/.gemini/config/plugins/field-report/hooks.json`, `~/.claude/settings.json`) for hosts actually installed/present on the machine (do not create empty config dirs for absent hosts).
  - Remove both bulleted and unbulleted legacy `For repository delivery work, read .../field-report/host-onboarding.md...` lines when cleaning `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`.
  - Remove or move aside stale `~/.local/share/field-report/host-onboarding.md` and `~/.local/share/field-report/cursor-onboarding.py` on install with a loud stdout notice.
- **`L4` (Drop unapproved `F1` carryovers — Audit §2.1, §2.2, §2.5):**
  - Drop required `intentSummary` from `intent` envelope validation and `"Intent Playback"` from gate output.
  - Drop saved `reports/*.md` (`renderFieldReportMarkdown`, `store.saveReport`).
  - Drop the `--actor` agent-name blocklist on `fr accept` (require non-empty `--actor` only, matching `1c0de7a`).
- **`L5` (`--brr` plan docs — Audit §2.3):** Drop `detectRepoBrr` automatic `docs/plans/*.md` detection and the `"SIGNED-OFF BRR PLAN"` label. Include plan docs only when `--brr <path>` is explicitly passed, labelled as context (`"Plan document (--brr — context, not hook-verified user words)"`).
- **`L6` (CRR openness, full `rawSource`, narrow fallback, prompt count in `removeProject` — Audit §2.4, §2.8, §2.9, §3.6):**
  - Restore `1c0de7a`'s open CRR model rule (accept any model on CRR) and `1c0de7a:docs/fr-workflow.md:20` guidance (*`"Launch 1–2 fresh subagents. Prefer local models; use cloud only if local cannot produce an envelope."`*).
  - Retain full `rawSource` reviewer text without `.slice(0, 100_000)` truncation (`1c0de7a` parity).
  - Narrow `R9` CLI fallback strictly to genuine spawn/missing-binary failures (`ENOENT`, exit codes `126`/`127`) or explicit pre-run authentication/billing rejection before review execution — never mid-run crashes that happen to mention words like `token` or `not found`.
  - Count `prompts/<id>/` in `fr project remove` so projects with captured prompts also require `--with-reviews` before deletion (`R12`).
- **`L7` (`fr doctor` warnings — Audit §2.7):** Downgrade `disableAllHooks: true` and disabled Antigravity plugin checks in `fr doctor` from hard failures to read-only warnings (`R4`).
- **`L8` (`brr` skill description — Audit §2.11e):** Restore `"not for a single PR"` in `skills/brr/SKILL.md` YAML `description`; keep audit/architecture review triggers in `skills/field-report/SKILL.md` (or separate without dropping `"not for a single PR"`).

### Confirmed One-Line Rulings (`C1`–`C10`)
- **`C1` (Audit §3.1 — Reviewer independence):** **Restore light independence:** `fr gate open` requires 3 distinct reviewer IDs across the 3 seats (`1c0de7a:src/policy.mjs:221-222`), and `SKILL.md` / `docs/fr-workflow.md` state that the owner never reviews their own branch (`1c0de7a:docs/fr-workflow.md:22,30`).
- **`C2` (Audit §2.6 — `assertUniqueRepo`):** **Accept**, deduping duplicate v2 `projects/*.json` entries sharing the same repo when copying projects across the v2 cutover (`L2`).
- **`C3` (Audit §2.10 — Calm PR review-thread wording):** **Approved now** (recorded as approved in this round, not attributed as earlier verbatim user wording; subject to `R1` user override): resolve fixed bot threads silently, reply at most once to human threads and leave for the human to resolve, and never post `@bot` triggers unless the user asks.
- **`C4` (Audit §2.11a — Version `0.3.0` + `plugin.json`):** **Accept.**
- **`C5` (Audit §2.11b — `fr init --host-hooks` & `FIELD_REPORT_HOME` / `FIELD_REPORT_FR_BIN`):** **Accept.**
- **`C6` (Audit §2.11c — `fr mrr --all` & `fr workflow owner`):** **Accept** (all behavioral rules remain subject to `R1` user override).
- **`C7` (Audit §2.11d — `fr-devin-review` workspace `.mcp.json` / `.devin/`):** **Revert hard refusal -> warn/note only**, matching `fr-cursor-review` (`1c0de7a:docs/fr-workflow.md:31`).
- **`C8` (Audit §3.2 — Removing workstream `--claim` / `--outcome`):** **Accept**; adjust TRR prompt's `"Claim is context"` (`1c0de7a:docs/fr-workflow.md:52`) to `"Branch and commit messages are context, not a product contract"`.
- **`C9` (Audit §3.3 — Removing workstream CRUD/status/events & `fr context` -> `fr status`):** **Accept**, and restore `1c0de7a:bin/fr.mjs:325`'s closing reminder line on `fr status` (adapted for branch-keyed `fr` and `R1`).
- **`C10` (Audit §3.4 & §3.5 — Deleting `repo-coordinator` / `workstream-orchestrator` skills & `fr review bind`):** **Accept.**

---

## Round 3 Polish Resolutions (Confirmed by User)

- **`P1` (Intent brief & `--notes` label):** Remove `"do not flag work deferred to other branches/PRs as missing"` and the `"Builder Technical Rationale"` heading from `src/runner.mjs`; keep R8's neutral wording (*"A single session's prompts may cover multiple branches or PRs."*). Render `--notes` **only when explicitly passed**, labelled verbatim: `"Owner notes (written by the builder; not user words, not a contract)"`.
- **`P2` (`unrequested scope`):** Remove `unrequested scope` from the shared all-seats blocking `findings` list in `mrrGuidance` (`src/runner.mjs`); keep scope drift as a scored signal (`scopeDrift`) and the `intent` seat's job, matching `main`.
- **`P3` (Restore 5 `main` items):**
  - Per-seat `Findings:` and `Unresolved:` lines in gate and status output (`1c0de7a:bin/fr.mjs:187-188`);
  - `"A fresh subagent is independent even when it uses the builder's model."` in review briefs (`1c0de7a:bin/fr.mjs:167`);
  - Design rubric phrase `"whether you would select the mechanism from scratch"` and intent rubric phrases `"assumptions about requirements they do not state"` and `"behavior a user would not expect"` (`1c0de7a:bin/fr.mjs:152-153`);
  - `fr accept` reminder `"Record it only when the user explicitly accepted the finding."`;
  - Cursor launcher note `"Record the stream's final type=result object"`.
- **`P4` (Antigravity plugin skill dirs):** Never delete real non-symlink directories in `~/.gemini/config/plugins/field-report/skills` — refuse (matching `main`'s `linkSkills` behavior across all hosts).
- **`P5` (Hard-cut leftovers):**
  - Drop silent renaming of legacy `delegationId`/`reviewerTaskId` fields;
  - Do not store sessionless prompts under `"default"` (skip writing when no session ID is present);
  - Remove leftover `~/.cursor/rules/field-report.mdc` on install (`R3`).
- **`P6` (Small fixes & Devin read-only guarantee):**
  - Replace `"R1"` references in shipped docs/skills with plain English;
  - Label Devin prompt-submit records `host: "devin"` (not `"claude"`);
  - Verify `devin` CLI permission flags/rules in `bin/fr-devin-review.mjs` so unlisted `Exec` commands and any file writes are explicitly denied; if `devin` cannot enforce that under `--permission-mode auto`, do not pass `--permission-mode auto`.
- **`P7` (`intent` Q1 & Q2):**
  - `fr doctor` warns (read-only) on any hook file (including `core.hooksPath` hook managers) that invokes `fr gate checkout` or `fr gate commit`;
  - CLI `fr mrr` (and `fr crr`) skips `launch: "native"` entries in a seat's list to run the first CLI-launchable entry instead of throwing (only throwing if every configured model on that seat is `native`, pointing to `--brief`/`--record`).
- **`P8` (Accepted remaining Round 2 cold-audit items):** Accept §1.1–1.4, §1.8–1.11, §2.4–2.5, and §3 edges as listed in `cold-audit-v2-raw.txt`.
