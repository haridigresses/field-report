# Field Report

Field Report gets a coding agent's work independently reviewed before the developer sees a pull request, and keeps a record of those reviews.

The reviewers are separate models, ideally from different labs. Each one starts fresh, with none of the author's conversation, and reads only the change. Field Report writes each reviewer a brief, records what comes back, and tells the developer whether the branch is READY or BLOCKED, and why. The coding agent drives all of this through the `fr` CLI and the `field-report` skill. The developer answers product questions and decides what to accept.

The agent can work in Claude Code, Codex, Cursor, Antigravity or Devin. Any CLI that can run read-only and print text can be a reviewer.

## The reviews

| Review | When | Who reviews | Recorded? |
|---|---|---|---|
| **CRR**, commit-ready review | Before a commit worth keeping | One or two fresh reviewers, any model | Yes, against the staged tree |
| **MRR**, merge-ready review | Once before opening a PR, and again when the developer asks for a final review | Three seats, each filled by a model the developer chooses | Yes, against the commit |
| **TRR**, tabula rasa review | When the developer asks, or on a large branch | Three fresh agents asking "should this exist, and is it the simplest shape?" | No; it's advice for the developer |
| **BRR**, build-ready review | Before work that spans several PRs | The developer and the agent, through the `brr` skill | No; the result is a plan the developer signs off on |

MRR's three seats each ask a different question:

- **correctness:** bugs, security, data integrity, error paths and tests.
- **design:** whether each piece needs to exist, and whether it's the simplest way to do the job.
- **intent:** whether the change does what was asked, and only that.

A reviewer returns GO or NO_GO, with findings, open questions and scores. In MRR, a NO_GO finding blocks until it's fixed and that seat reviews the fixed commit, or until the developer accepts it. A CRR NO_GO blocks nothing: it's feedback for the commit, and only MRR decides READY.

## How it works

1. **Brief.** On a branch, `fr mrr` (or `fr crr`) writes one prompt file per seat. Each file holds the instructions, the recorded decisions, and the exact diff under review, so reviewers never need to run git. `fr` then prints the command that launches each seat's model, filled in from the developer's config.
2. **Review.** The agent runs those commands. Each reviewer runs read-only and prints a JSON verdict as text.
3. **Record.** `fr mrr --record <output>` stores the verdict in the branch's log and gives each finding an id (`F1`, `F2`, …).
4. **Gate.** `fr gate open` says READY when every seat's latest review is a GO, or a NO_GO whose findings the developer accepted. A GO carries forward as the branch moves, so ordinary fixes don't need a new panel. `fr gate bots` also checks the pull request's CI results and unresolved review threads.

Agents learn the workflow from the `field-report` skill. When a session starts in a registered repo or one of its worktrees, a small hook tells the agent "Field Report is active here." Nothing is added to the repository itself, so teammates who don't use Field Report never see it.

## What it doesn't do

- **It doesn't run reviewers.** It prints the commands, and the agent runs them.
- **It doesn't block anything.** There are no git hooks and no wrappers around `git` or `gh`. READY and BLOCKED are information, so anyone can still commit, push or merge.
- **It doesn't open or merge pull requests.** The skill tells agents to wait for the developer to ask.
- **It isn't CI.** It records model reviews; tests and CI run as before. `fr gate bots` only reads their results.
- **It doesn't keep conversations.** Reviewers see the diff, the commit messages and the decisions recorded with `fr decide`, nothing else.

## Install

The developer's machine needs:

- Node 20 or newer;
- git;
- `gh`, signed in, which `fr gate bots` uses to read the pull request for the current branch;
- each reviewer CLI the config uses, signed in.

```sh
git clone https://github.com/haridigresses/field-report ~/field-report
cd ~/field-report && node scripts/install.mjs
~/.local/bin/fr doctor
```

Install does five things:

- writes `fr` and `fr-cursor-review` to `~/.local/bin`;
- links the skills (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`) into each agent host it finds;
- adds one SessionStart hook entry per host;
- copies an example config to `~/.config/field-report/config.json` if there isn't one;
- creates the state folder.

It also prints the PATH line to add if `~/.local/bin` isn't on PATH, and it refuses to overwrite anything that isn't Field Report's. Keep the clone where it is: the binaries and links point into it, and `git pull` updates Field Report.

Codex runs a new or changed hook only after it's trusted, so open `codex` and approve the hook under `/hooks`.

**To uninstall,** run `node scripts/uninstall.mjs`. It removes exactly what install added: the hook entries, the skill links into this clone and the two binaries. Add `--purge` to also delete the review history and config.

## Usage

Register each repository once. Its worktrees are included.

```sh
fr project add myapp --repo ~/code/myapp --base main --github owner/myapp
```

Each project also says where agents should file follow-up todos and keep plans for multi-PR work: GitHub Issues and `docs/plans/` by default, or Linear, Notion or Ref (`--todos`, `--plans`, or the settings page). Field Report stores only these pointers; the todos and plans live in those tools.

A typical branch:

```sh
git add -p && fr crr                        # brief a commit-ready review of what's staged
fr crr --record <output> --model <id>       # record it before committing
git commit

git fetch origin && fr mrr --notes "why this change exists"
# run the three printed commands, then record each result:
fr mrr --record <output> --brief <id>
fr gate open                                # READY, or BLOCKED and why

fr decide "Removing a project deletes its history"         # record the developer's answer to a product question
fr accept --finding F2 --reason "Unlikely and fails safe" --actor <developer's name>
fr gate bots                                # once the pull request is open
```

Three more commands:

- `fr status` shows the branch's reviews, findings and decisions.
- `fr ui` opens a local settings page at `http://127.0.0.1:4177/settings` for reviewer models and projects.
- `fr doctor` checks the install, the config, and that each seat has a reviewer CLI that can run on this machine. Trim the config to the CLIs installed.

## Choosing reviewers

The config lists each reviewer model with the shell command that launches it. Each seat then lists the models allowed to fill it; the first is the default.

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

Field Report fills in these placeholders:

- `{prompt}`, `{output}` and `{repo}`, shell-quoted;
- `{model}`;
- `{diff}`, the read-only `git diff` command. A reviewer needs it only when a diff is too large (over about 300 KB) to put in the brief.

Adding a model or a new CLI is a config edit, not a code change. The command just has to run read-only and print text that contains the JSON verdict.

The example config ships read-only commands for:

- **Codex:** its read-only sandbox.
- **Claude Code:** only Read, Grep, Glob and the diff command, with no MCP servers.
- **Cursor:** through `fr-cursor-review`, which gives Cursor a temporary copy of the developer's Cursor settings that denies file writes, allows only `git diff --no-ext-diff`, `git show`, `git log`, `cat`, `head`, `tail`, `wc`, `grep` and `ls` (refusing git's `--output` and `--ext-diff`), and drops user-level MCP servers. Cursor's own sandbox stays off, because with it on Cursor wrote files despite the deny rules. The real settings aren't changed.
- **Antigravity:** no git commands except the exact `{diff}` fallback, plus `cat`, `head`, `tail`, `wc`, `grep` and `ls`, with writes, edits and MCP denied. (Its deny patterns don't reliably stop flags like `git log --output`, so git is limited to that one exact command.) It reads the brief by path, so a long brief isn't cut off.

These limits are enforced by each CLI's own permission rules, so they are only as strong as those rules. `rg` is left out because `rg --pre` runs programs.

## Good practice

- **Use a different lab for each seat.** Three labs disagree more usefully than three models from one.
- **Run MRR once before the PR, not on every push.** A GO carries forward. Use CRR for fixes and bot feedback, and the developer asks for a final MRR when ready to merge.
- **Fix real findings, and accept the rest deliberately.** Weigh each finding by how likely it is and how much it would hurt. An unlikely problem that fails safely is usually worth accepting with a reason, not worth new machinery.
- **The developer answers product questions.** When a reviewer raises one, the agent brings it to the developer and records the answer with `fr decide`. Later briefs include it, and reviewers check it against the change rather than taking it on trust.
- **Start new work on a new branch name.** Decisions and reviews belong to the branch name.
- **Test a new launch command on a small prompt first.** Reviewer CLIs differ in how they sandbox, prompt and print, and it's better to find out before a real review.
- **Ask for a TRR on large or long-running branches.** It's the review most likely to say what to cut.

## Reference

**Reviewer output.** A JSON object with:

- `verdict`: GO or NO_GO;
- `findings`, `unresolved` and `questions`: lists of strings;
- `summary`;
- `scores`, five numbers from 0 to 100: `mergeReadiness`, `structuralRisk`, `implementationQuality`, `evidenceConfidence` and `outcomeConfidence`;
- `simplerPath`: the simpler shape the reviewer considered.

**Files.**

- State lives in `~/.local/state/field-report`: one log per project and branch, plus each brief's prompt and raw output. `FIELD_REPORT_STATE_ROOT` moves it.
- Config lives in `~/.config/field-report/config.json`. `FIELD_REPORT_CONFIG` moves it.

**Hosts.**

| Host | Hook file | Skills folder |
|---|---|---|
| Codex | `~/.codex/hooks.json` | `~/.codex/skills` |
| Claude Code | `~/.claude/settings.json` | `~/.claude/skills` |
| Cursor | `~/.cursor/hooks.json` | `~/.cursor/skills` |
| Devin | `~/.config/devin/config.json` | `~/.config/devin/skills` |
| Antigravity | `~/.gemini/config/plugins/field-report/hooks.json` | `~/.gemini/config/plugins/field-report/skills` |

Each hook runs `~/.local/bin/fr hook session-start`. In a registered repository it adds one line of context saying Field Report is active, in the JSON shape that host expects. Anywhere else it prints `{}`, which hosts treat as nothing to add. It always exits 0.

`fr --help` lists every command and flag.

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
