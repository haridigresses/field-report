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

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
