# Field Report

Field Report is a thin, branch-keyed control loop around repository delivery. It keys reviews automatically to `(project, branch, head)` (and staged `tree` for CRR), runs or records CRR and three-seat MRR, and gates readiness for pull requests and CI bots. **The user's word always rules — explicit user instructions override any behavioral default.** Field Report never auto-opens pull requests or merges.

Each project says where todos go (GitHub Issues by default, or Linear, Notion, or Ref) and where build plans live; Field Report stores only those pointers. Each target repository's `merge-ready-review.md` owns merge quality. Your config file chooses the MRR reviewer models (see [Seats](#seats)). Cursor Cloud Agents reach the host `codex` and `claude` CLIs through My Machines when a worker for that checkout is online.

## Core loop

- **The user's word always rules.** Explicit user instructions override any behavioral default. Agents never skip Field Report on their own or infer a skip from casual/urgent phrasing. When the user explicitly says to skip Field Report, open a normal PR (`gh pr create` — no `--draft` requirement, no `fr waive` command), and `fr status` displays `MRR: no MRR`.
- Coordinators and owners title their session with the key `fr identity` prints (for example `aon/owner`) where the host allows, so the user can find it. It is a label only. The user does not name agents. Reviewers take no title.
- Before you run `git commit` on a commit you intend to keep, stop and run CRR (`fr crr --brief` + `fr crr --record` on 1–2 fresh subagents preferring local models — CRR accepts any model on `--brief`/`--record` — or `fr crr` via configured CLI) against the exact staged tree. The owner never reviews their own branch. One verdict per staged tree, no shopping. WIP or amend is owner judgment. Findings are for the owner on that staged tree; CRR records scores/findings for `fr status` and `fr gate crr`, and never blocks `fr gate open`.
- MRR (`fr mrr` across three seats whose valid models come from your config file; see [Seats](#seats)) before a PR is opened. Each seat is decided by its review of the commit nearest HEAD within `baseHead..head`; READY means every seat's deciding review is a GO, or a NO_GO whose findings the user accepted (`fr accept <F-id> --reason <text> --actor <who>`), from 3 distinct reviewers (`reviewerId`) who are not the owner. Earlier GOs carry forward and the gate prints what each seat has not seen. After a fix, rerun only the seat that said NO_GO (`fr mrr --seat <role>`). A seat reviews each exact head once. Reviewers return unsettled product choices as `questions`; ask the user and quote the user's answer verbatim with `fr decide "<exact user quote>"`. The full rules live in `fr workflow`. Reviews never require permission. After that, CRR through feature work and bot cycles. Final MRR only when the user asks. The agent may argue that the delta is not substantive enough to re-run the panel (diff size is a proxy for sensitivity, not the test). The user's word always rules.
- Do not auto-open a PR. After `fr gate open` is READY, the owner or the user may open one.
- After bots/CI, `fr gate bots` is merge-readiness evidence, not merge permission. An empty GitHub check rollup or an unresolved review thread (bot or human) keeps that gate blocked. Never dismiss failing CI checks as "pre-existing baseline" without reading every failing job's log (`gh run view <run-id> --log-failed`).
- Borderline CI flake vs real: consult one seated model (`fr seats`) once. Not a hard gate.
- Never merge a PR unless the user explicitly says to merge it (when the user says merge it, merge it). Field Report itself never merges.

## State

Canonical mutable state lives outside the source checkout:

```text
~/.local/state/field-report/
  config.json
  projects/
  branches/
  dispositions/
  decisions/
  prompts/
  briefs/
```

Override this location in tests or isolated environments with `FIELD_REPORT_STATE_ROOT`.

## Install

Prerequisites: Node 20+, git, `gh` (signed in; `fr gate bots` uses it), and the CLI for each launcher your seat config uses (`codex`, `claude`, `cursor-agent`, `agy`, or `devin`), installed and signed in. CLI launches run through `zsh`.

```bash
git clone https://github.com/haridigresses/field-report ~/field-report
cd ~/field-report && node scripts/install.mjs && fr init
fr doctor
```

Keep the clone where it is: the launchers and skill links point into it, and `git pull` updates Field Report. On install, Field Report:

- Writes `~/.local/bin/fr`, `~/.local/bin/fr-cursor-review`, and `~/.local/bin/fr-devin-review` (there is no `gh` wrapper, no `PreToolUse` blocking hook, and no git `pre-commit` hook).
- Ensures `~/.local/bin` (and `/opt/homebrew/bin` on macOS if present) are on `PATH` in `~/.zshenv` so non-interactive GUI agent shells (`Antigravity`, `Cursor`) resolve `fr` and `gh`, printing loudly to stdout every file and line modified (never editing `.zshrc` or `.bashrc` aliases).
- Installs passive, non-blocking `SessionStart`/compaction and prompt-capture hooks (which always exit `0` and emit `{}` / 0 tokens in non-FR repositories) plus canonical skill symlinks (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`) for each of the 5 supported hosts actually installed on the machine (`Codex`, `Claude Code`, `Cursor`, `Antigravity`, `Devin CLI` — without creating empty config directories for absent hosts), removes legacy static Field Report marker blocks and onboarding lines from `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` while leaving all other user content untouched, removes stale `~/.local/share/field-report/host-onboarding.md`, `cursor-onboarding.py`, and `~/.cursor/rules/field-report.mdc`, and removes any FR-managed `.git/hooks/pre-commit` files in registered repositories (restoring `.field-report-preserved` if present).
- Moves any legacy v2 workstream state in `~/.local/state/field-report` aside to `~/.local/state/field-report-v2-backup-<YYYYMMDD>` and preserves existing `projects/*.json` whose `repoPath` exists on disk (deduping duplicate repos) with a loud stdout notice.

`fr doctor` only reads. It checks Node, git, the `fr` launcher, `PATH` and `~/.zshenv`, shell rc footguns (read-only warning if `claude` is aliased with `--system-prompt-file` without `--append-system-prompt-file`), installed hosts' skill links and passive hooks (warning read-only if Codex hooks lack a `trusted_hash` in `~/.codex/config.toml`, if Claude sets `disableAllHooks: true`, or if the Antigravity plugin is disabled), the state root, the seat config, the CLI and model list for each configured model, `gh`, and each registered project's repository path (warning read-only if any hook file, including `core.hooksPath` hook managers, invokes legacy `fr gate checkout` or `fr gate commit`). It exits nonzero while anything is FAIL. Rerun it after editing the config or adding a project.

### Install with your agent

Paste this into Claude Code, Codex, Cursor, Antigravity, or Devin:

```text
Install Field Report for me.
1. Clone https://github.com/haridigresses/field-report to ~/field-report (or git pull if it exists), then run: node scripts/install.mjs && fr init
2. Run fr doctor and fix what it reports. For each seat in the config file that fr seats prints on its Config line, ask me which models I have access to and edit the config so every seat's first model is one I can run. Do not guess model ids; for Cursor, Antigravity, or Devin, use ids from cursor-agent --list-models, agy models, or devin models list --format json.
3. Ask me which repositories to register. For each, run fr project add <id> --label <label> --repo <path> --github <owner/repo>. Ask where todos go (GitHub Issues in that repo by default, or Linear, Notion, or Ref) and where build plans live (docs/plans/ by default); for anything but the defaults run fr project update <id> --todos <service> --todos-reference "<where>" and --plans <service> --plans-reference "<where>".
4. Finish with fr doctor and fr seats, and show me both outputs.
Do not change anything inside my repositories.
```

Run `fr version` to see the running package version, runtime source directory, and that source checkout's Git revision. This identifies which checkout an installed launcher uses, regardless of the current working directory. A runtime without Git metadata reports the revision as unavailable.

Add repositories deliberately:

```bash
fr project add aon --label AON --repo /path/to/aon --github owner/aon
fr status
```

Todos default to GitHub issues in the project's own repository (agents use `gh issue create`). To send them elsewhere, name the service and, in free text, where in it:

```bash
fr project update aon --todos linear --todos-reference "ENG, label agent-todo"
```

`--todos` is `github`, `linear`, `notion`, or `ref`. The reference is free text: a repo and label for GitHub, a team and label for Linear, a database or page for Notion, a parent ref for Ref. Changing the service drops the old reference unless you give a new one; `--clear-todos-reference` removes it. `fr status` prints it on its `Todos:` line and `fr project list` shows it. Owners need that service's CLI or MCP connector authorized; reviewers never file todos.

Repo `.cursor/permissions.json` is Auto-review classifier steering so review CLI launches are not treated as sensitive egress. It is not a Cursor IDE executable allowlist; that remains Settings → Agents → Approvals & Execution. Reviews never require permission.

Do not wrap `git commit` or `gh`, add `PreToolUse` blocking hooks, add `fr catchup` / heartbeat, collapse MRR into a family panel, or put product questions in Field Report. Those were previous iterations.

## Seats

Field Report hardcodes no model names. Your config file lists the models valid for each MRR seat and how each model launches. The installer creates it from [`config/config.example.json`](config/config.example.json) at `~/.config/field-report/config.json` (override the path with `FIELD_REPORT_CONFIG`) and never overwrites it.

```json
"design": {
  "models": [{ "id": "gemini-4-neon", "launch": "cursor", "cliModel": "gemini-4-neon-high" }]
}
```

- Each MRR seat lists its valid models. The first is the default; `--model` picks another listed one. A model not listed for an MRR seat cannot review it; add it to the config first. CRR (`fr crr --brief` / `--record`) accepts any model, preferring local models.
- The shipped example seats three labs (OpenAI, xAI, Anthropic). That is a suggestion for diversity of thought, not a rule: one model may serve every seat (from distinct reviewer invocations).
- Model ids match through a `cursor-` prefix and effort suffixes, so `cursor-grok-4.6-high` is `grok-4.6`. A model listed in two seats launches the same way in both.
- `launch` is `codex`, `claude`, `cursor` (through `fr-cursor-review`), `agy`, `devin` (through `fr-devin-review`), or `native`. Any MRR seat may run either via CLI (`fr mrr`, skipping `launch: "native"` entries to run the first CLI-launchable model in a seat's list, and falling back down the seat's configured list only on genuine CLI spawn/missing-binary failure or pre-run authentication/billing rejection) or via a fresh subagent (`--brief` / `--record`), provided the model is on that seat's configured list in `config.json`. `cliModel` is the id that launcher expects, when it differs.

To edit seats and projects (including each project's plan home) in a browser instead, run `fr ui` and open `http://127.0.0.1:4177/settings` (`/` redirects to `/settings`). Model fields suggest models from `cursor-agent`, `agy`, and `devin` plus the models already in your config; any id still works. Remove a project you no longer use with `fr project remove <id>`; add `--with-reviews` to delete its stored branch records and captured prompts too. The page is local only, checks the config with the same rules as `fr`, and refuses to save an invalid one. When a new model ships, edit the config. `fr seats` prints the resolved panel. Each MRR brief pins its seat's valid list, so editing the config changes new briefs only, never recorded reviews.

### Plan home

Each project says where its build-ready review (BRR) plans live. The default is `docs/plans/` in the repository.

```bash
fr project update aon --plans ref --plans-reference "Engineering plans"
```

- `--plans` is `repo`, `linear`, `notion`, or `ref`. `--plans-reference` is optional free text naming the team, page, or parent document; it does not apply to `repo`. Changing the service drops the old reference unless you give a new one; `--clear-plans-reference` removes it.
- Field Report only prints it: on the `Plans:` line of `fr status`, in `fr project list`, and in `fr identity` (pass `--brr <plan-file>` to `fr mrr` when supplying a plan document as context). The agent reads and writes the plan through its host's MCP connector for that service, and asks the user if it has none.
- Plan homes used to live in the config file; a `plans` key there now fails with a pointer to this command.

### Seat names

The seats are `correctness` (bugs, security, data integrity, error paths, tests), `design` (how it is built: whether it is needed, simplicity, boundaries), and `intent` (what it does: whether it matches the user's requests, `--brr` plan context, and decisions, and only that).

They were renamed from `deep-code-review`, `structural-challenge`, and `fable-challenge` as a hard cut. Rename those keys in your config file.

## My Machines

Cursor Cloud Agents can invoke the host `codex` and `claude` CLIs on this host when a My Machines worker is running for the target checkout. Field Report prints the CLI recipe; Cursor owns the worker.

```bash
agent worker start --name local --worker-dir /path/to/this/repo
fr machines invoke codex --prompt-file /tmp/brief.txt --cwd /path/to/this/repo --kind review
```

Start that worker for this checkout only. Route a Cloud Agent from the environment picker, or with `worker=local` / `machine=local`. See `docs/mymachines.md`. Prefer native same-type launch; Cloud Agents use the CLI. Use ordinary `claude`, never `claude-aws`.

## Flow

```bash
fr identity --role owner
fr status
fr workflow owner

# Quote explicit user product decisions verbatim on the branch:
fr decide "Use SQLite for the local cache"

# Before git commit on a commit you intend to keep:
git add -A
fr crr --brief
# (launch 1-2 fresh subagents, prefer local models, then record)
fr gate crr

# Before opening a pull request (runs correctness, design, intent in parallel):
git fetch origin
fr mrr
fr gate open
# Owner or user may now open a pull request. Field Report does not auto-open one.
# Feature work and bot cycles use CRR. Do not re-run MRR because HEAD moved.

# Earlier seat reviews carry forward. When the user asks for final MRR, run fr mrr --all on current HEAD.
# Only when the user explicitly accepts a finding:
# fr accept F3 --reason "<the user's reason>" --actor <who>

fr gate bots
```

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
