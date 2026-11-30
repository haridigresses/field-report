# Field Report

Field Report helps coding agents get their work reviewed before a pull request, and records that the reviews happened.

## What it is

**A small CLI that works on the current branch.**

| Command | What it does |
|---|---|
| `fr crr` | Prints a self-contained review brief for the staged tree. |
| `fr mrr` | Prints a brief for each MRR seat: correctness, design and intent. |
| `fr crr --record`, `fr mrr --record` | Records a reviewer's result against the exact tree or head it reviewed. |
| `fr status`, `fr gate open` | Says READY or BLOCKED, and why. A seat's GO carries forward until the user asks for a final MRR. |
| `fr decide` | Records a user decision so later briefs carry it. |
| `fr accept` | Records that the user accepted a specific finding. |
| `fr gate bots` | Reports the PR's CI checks and unresolved review threads. |
| `fr project`, `fr seats`, `fr doctor`, `fr ui` | Housekeeping. |
| `fr init` | Creates the state folder and nothing else. |

**Reviewer models, chosen by the user.** A config file lists which models may fill each review seat and the command that launches each one. Adding a model or a CLI means editing that file, not the code.

**Skills that hold the judgment.** They cover:

- when to run CRR, MRR, TRR or BRR;
- how to launch the command a brief gives you;
- how to weigh findings;
- when a question belongs to the user;
- how to handle bots and CI.

The skills are written as sensible defaults, not commandments. They don't name specific hosts or models. Codex, Claude, Cursor, Antigravity and Devin are all just launch commands in the config.

**A local settings page** for reviewer models and projects. A read-only Battlefield view of branches, PRs and review state comes later.

**A surgical install and uninstall.**

Install does four things:

- puts `fr` in `~/.local/bin`;
- links the skills into each host you have;
- adds one SessionStart hook entry per host;
- writes an example config.

The hook runs `fr` by absolute path. A registered repo includes all of its worktrees, matched by their shared git common dir. In a registered repo the hook prints one line of fact, such as "Field Report is active for <project> (base <branch>); use the field-report skill". Everywhere else it prints nothing. It always exits 0.

Uninstall removes exactly what install added. It finds those pieces by marker, not from a manifest: hook entries whose command is `fr hook`, skill links that point into this checkout, and the `fr` binaries. State and config stay unless you ask for a purge. Repositories are never touched, so teammates without Field Report see nothing.

## What it is not

- **An enforcement layer.** It doesn't wrap `gh` or `git`, and it adds no blocking hooks and no git hooks. READY and BLOCKED are information. The agent and the user decide what to do with them.
- **A reviewer launcher.** Field Report prints the command and the agent runs it.
- **A transcript store, or a judge of what the user said.** Decisions are recorded when the agent records them.
- **A shell-config editor or a migration tool.** If PATH needs a change, install prints the line to add. A version jump is a hard cut: move the old state aside by hand.
- **A tracker.** Todos and plans live wherever the user keeps them.
- **A merge gate.** Field Report never merges and never stops the user from merging.
- **The place every agent incident gets fixed.** Fix the skill's wording first. The tool changes when the user asks for a tool change.

## How this page is used

This page is the spec, and only the user changes it. Plans, rulings, audits and reviewer suggestions are proposals.

A reviewer finding that would add code goes to the user as a question. It is not a task for the builder.

Reviewers judge a change against this page. They ask whether each piece should exist before they ask whether it is built correctly.

## Install

Requires Node 20 or newer, git, and `gh` for `fr gate bots`.

```sh
git clone https://github.com/haridigresses/field-report ~/field-report
cd ~/field-report && node scripts/install.mjs
~/.local/bin/fr init
~/.local/bin/fr doctor
```

Keep the clone where it is: the binaries and skill links point into it, and `git pull` updates Field Report.

`scripts/install.mjs` writes `fr` and `fr-cursor-review` to `~/.local/bin`, and, for each host that is present, links the skills (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`) into its skills folder and adds one SessionStart entry to its hook file. It writes `config/config.example.json` to `~/.config/field-report/config.json` if there is no config yet, and prints the PATH line to add if `~/.local/bin` is not on PATH. It refuses to replace anything that isn't Field Report's: a real file or folder where a skill link goes, a link into somewhere other than a Field Report checkout, or an `fr` or `fr-cursor-review` that isn't a Field Report launcher. Running it again refreshes the same pieces.

| Host | Hook file | Entry | Skills |
|---|---|---|---|
| Codex | `~/.codex/hooks.json` | `hooks.SessionStart[]`, matcher `startup\|clear\|compact` | `~/.codex/skills` |
| Claude Code | `~/.claude/settings.json` | `hooks.SessionStart[]` | `~/.claude/skills` |
| Cursor | `~/.cursor/hooks.json` | `hooks.sessionStart[]` | `~/.cursor/skills` |
| Devin | `~/.config/devin/config.json` | `hooks.SessionStart[]` | `~/.config/devin/skills` |
| Antigravity | `~/.gemini/config/plugins/field-report/hooks.json` | `field-report.SessionStart[]` | `~/.gemini/config/plugins/field-report/skills` |

A host is present when its CLI is on PATH or its config folder exists. Each entry runs `~/.local/bin/fr hook session-start`. Outside a registered repo it prints `{}`, which every host treats as nothing to add. Codex runs a new or changed hook only after you trust it: open `codex` and approve it under `/hooks`.

To remove it: `node scripts/uninstall.mjs` removes hook commands that run a program named `fr` with `hook session-start` (other commands in the same group stay), skill links into this checkout, and the two binaries. Hook files, skills folders and host folders left empty by that go too, so nothing left behind makes a host look present. `--purge` also deletes the state folder and the config.

Paths can be moved with `FIELD_REPORT_STATE_ROOT` (default `~/.local/state/field-report`) and `FIELD_REPORT_CONFIG` (default `$XDG_CONFIG_HOME/field-report/config.json`, else `~/.config/field-report/config.json`).

## Usage

Register a repository once. Its worktrees come with it, and a second registration of the same repository is refused.

```sh
fr project add myapp --repo ~/code/myapp --base main --github owner/myapp
```

On a branch of that repository:

```sh
git add -p && fr crr          # brief a review of the staged tree
fr crr --record <output> --model <id>
git commit

git fetch origin && fr mrr --notes "why this change exists"
fr mrr --record <output> --brief <id>   # once per seat
fr gate open                  # READY or BLOCKED, and why

fr decide "Removing a project deletes its history"
fr accept --finding F2 --reason "Unlikely and fails safe" --actor <who>
fr status
fr gate bots                  # after the pull request is open
```

Each brief writes its prompt to a file, with the exact diff under review inside it (base..HEAD for MRR, HEAD..the staged tree for CRR), so reviewers read files but never need to run git. A diff over about 800 KB is left out; `fr` says so and the prompt gives the `git diff` command instead. `fr` prints, for a configured model, the launch command with the paths filled in. Run it, or hand the prompt file to a fresh subagent; recording works the same either way. `--record` reads the reviewer's raw output, finds the JSON object in it, and takes the brief id from `--brief`, from the output's `briefId`, or from the one open brief on this branch and HEAD (and, for CRR, the tree staged now). It keeps a copy of the raw output beside the brief as `briefs/<id>.out`. Briefing the same seat, target and model again reuses the open brief and rewrites its prompt. Decisions stay with the branch name, so start new work on a new branch name.

The JSON object holds `verdict` (GO or NO_GO), `findings`, `unresolved` and `questions` (string arrays, possibly empty), `summary`, five 0–100 `scores` (`mergeReadiness`, `structuralRisk`, `implementationQuality`, `evidenceConfidence`, `outcomeConfidence`), and `simplerPath`.

State is one append-only log per project and branch under the state folder, plus the prompt files. Moving to a new version is a hard cut: move the old state folder and config aside by hand.

### Config

```json
{
  "schemaVersion": 2,
  "models": {
    "claude-opus-5-5": { "launch": "cd {repo} && claude --print ... --model {model} < {prompt} > {output}" }
  },
  "seats": {
    "correctness": ["gpt-6-astra", "gpt-5.6-sol"],
    "design": ["grok-4.6"],
    "intent": ["claude-opus-5-5"]
  }
}
```

Each model has a launch command. The placeholders are `{prompt}`, `{output}` and `{repo}` (filled in shell-quoted), `{model}`, and `{diff}`, the exact read-only `git diff` command for the target. Briefs carry the diff itself, so `{diff}` matters only when a diff is too large to embed and the reviewer must run the command; the shipped Claude commands allow it for that case. Each seat lists the models that may fill it; the first is the default. A model in no seat can still run CRR. Have each command print plain text: recording looks for the JSON object in whatever the reviewer wrote, so a new CLI needs no code. The shipped example has read-only commands for Codex, Claude Code (Read, Grep, Glob and the exact `{diff}` command, no MCP), Cursor through `fr-cursor-review` (which hides user-level Cursor MCP and gives Cursor a copy of your CLI config patched to deny all file writes and allow only read-only inspection commands; your own config is not edited), and Antigravity, which is told to read the brief file by path (so a long brief is never cut off as an argument) and kept read-only by its allowlist of inspection commands and its write, edit and MCP denies. (It runs without `--sandbox`, which cannot read a worktree's git folder outside the checkout.) `fr seats` prints the panel; `fr ui` edits models, seats and projects at `http://127.0.0.1:4177/settings`.

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
