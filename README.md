# Field Report

Field Report keeps a coding agent building what the developer asked for, gets the work independently reviewed before the pull request is marked ready, and keeps a record of those reviews.

Before building, the agent writes a short spec, and the developer approves it in chat. Once the first commit is pushed, the spec becomes the draft pull request's description. The reviewers are separate models, ideally from different labs. Each one starts fresh, with none of the author's conversation, and reads only fixed rubric text, the diff, the spec and the developer's own captured messages. Field Report writes each reviewer a brief, records what comes back, and tells the developer whether the branch is READY or BLOCKED, and why. The coding agent drives all of this through the `fr` CLI and the `field-report` skill. The developer owns the product decisions and decides what to accept.

The agent can work in Claude Code, Codex, Cursor, Antigravity or Devin. Any CLI that can run read-only and print text can be a reviewer.

## The reviews

| Review | When | Who reviews | Recorded? |
|---|---|---|---|
| **CRR**, commit-ready review | Before a commit worth keeping | One or two fresh reviewers, any model | Yes, against the staged tree |
| **MRR**, merge-ready review | Before the PR is marked ready, and again when the developer asks for a final review | Three seats, each filled by a model the developer chooses | Yes, against the commit |
| **TRR**, tabula rasa review | When the developer asks; the agent may suggest it on a large branch | Each panel seat's default model, fully cold: "should this exist, and is it the simplest shape?" | No; it's advice for the developer |

MRR's three seats each ask a different question:

- **correctness:** bugs, security, data integrity, error paths and tests.
- **design:** the TRR questions, asked of the diff against the spec (PR description): is anything overbuilt or assumed, and is this the simplest shape?
- **intent:** whether the diff does what the spec and the developer's own messages ask, and only that.

**First-use** isn't an MRR seat. When the developer asks, `fr first-use` clones HEAD into a fresh temporary folder and prints the launch command for the default first-use model, which tries the project for its purpose and reports where a new user would get stuck. Nothing is recorded; the agent brings the findings to the developer.

A reviewer returns GO or NO_GO, with findings, open questions and scores. In MRR, a NO_GO finding blocks until it's fixed and that seat reviews the fixed commit, or until the developer accepts it. A seat that reviews again accounts for each of its earlier findings by ID, so a GO can't silently drop one. A CRR NO_GO blocks nothing: it's feedback for the commit, and only MRR decides READY.

## How it works

1. **Capture.** In a registered repository, a prompt hook keeps each message the developer sends, word for word, with the end of the agent message it answers where the host's transcript gives it (Claude Code, Codex and Cursor; Devin's hook doesn't name a transcript, and Antigravity has no prompt hook).
2. **Brief.** On a branch, `fr mrr` (or `fr crr`) writes one prompt file per seat. Each holds fixed rubric text and the exact diff under review, so reviewers never need to run git. Design also gets the spec, which is the description of the branch's open pull request; intent gets the spec and the developer's captured messages, this branch's first, then the most recent of other branches' (shown oldest first), up to about 200 KB, with a count of any left out. Nothing the agent wrote goes in: no notes, commit messages or decisions. `fr` then prints the command that launches each seat's model, filled in from the developer's config.
3. **Review.** The agent runs those commands. Each reviewer runs read-only and prints a JSON verdict as text.
4. **Record.** `fr mrr --record <output>` stores the verdict in the branch's log and gives each finding an id (`F1`, `F2`, …).
5. **Gate.** `fr gate open` says READY when correctness, design and intent have each reviewed this exact HEAD and no finding is open, unless the developer accepted it. Otherwise it says BLOCKED, and why; a seat whose latest review is of an earlier commit is named with that commit. `fr gate bots` also checks the pull request's CI results and unresolved review threads.

Agents learn the workflow from the `field-report` skill. When a session starts in a registered repo or one of its worktrees, a small hook tells the agent "Field Report is active here." Nothing is added to the repository itself, so teammates who don't use Field Report never see it.

## What it doesn't do

- **It doesn't run reviewers.** It prints the commands, and the agent runs them.
- **It doesn't block anything.** There are no git hooks and no wrappers around `git` or `gh`. The gate is information, so anyone can still commit, push or merge.
- **It doesn't check the spec or product questions.** The developer approves the spec in chat, and the skill tells agents that an unanswered product question means the branch isn't ready; `fr` checks neither.
- **It doesn't open, edit or merge pull requests.** It only reads the open pull request's description and checks with `gh`. The skill has the agent open the draft pull request and mark it ready at READY; merging stays with the developer.
- **It isn't CI.** It records model reviews; tests and CI run as before. `fr gate bots` only reads their results.
- **It doesn't keep conversations.** It keeps the developer's own messages in registered repositories, for the intent seat; not the agent's side of the conversation beyond the end of the message each one answers.
- **It can't tell a person from a script.** The prompt hook keeps every prompt sent to a host session in a registered repository. Scripted or automated runs (a CLI driven from a script, a scheduled job) should set `FIELD_REPORT_REVIEW=1`, which every reviewer launch command already does; otherwise their prompts are kept as if the developer wrote them. The variable also silences the SessionStart line, so such a run isn't told Field Report is active.

## Install

The developer's machine needs:

- Node 20 or newer;
- git;
- `gh`, signed in, which `fr mrr` uses to read the spec from the branch's pull request and `fr gate bots` uses to read its checks;
- each reviewer CLI the config uses, signed in.

```sh
git clone https://github.com/haridigresses/field-report ~/field-report
cd ~/field-report && node scripts/install.mjs
~/.local/bin/fr doctor
```

Install does five things:

- writes `fr` and `fr-cursor-review` to `~/.local/bin`;
- links the skills (`field-report`, `fr-grill-me`, `fr-ask-questions`) into each agent host it finds, and removes the link to the old `brr` skill;
- adds a SessionStart hook entry and, where the host has one, a prompt-submit entry per host;
- copies an example config to `~/.config/field-report/config.json` if there isn't one;
- creates the state folder.

It also prints the PATH line to add if `~/.local/bin` isn't on PATH, and it refuses to overwrite anything that isn't Field Report's. Keep the clone where it is: the binaries and links point into it. To update, `git pull` and run install again.

Codex runs a new or changed hook only after it's trusted, so open `codex` and approve the hook under `/hooks`.

**To uninstall,** run `node scripts/uninstall.mjs`. It removes exactly what install added: the hook entries, the skill links into this clone and the two binaries. Add `--purge` to also delete the review history, the captured messages and the config.

## Usage

Register each repository once. Its worktrees are included.

```sh
fr project add myapp --repo ~/code/myapp --base main --github owner/myapp
```

Each project also says where agents should file follow-up todos and keep plans for multi-PR work: GitHub Issues and `docs/plans/` by default, or Linear, Notion or Ref (`--todos`, `--plans`, or the settings page). Field Report stores only these pointers; the todos and plans live in those tools.

A typical branch:

```sh
# the agent writes a spec, the developer approves it in chat
git add -p && fr crr                        # brief a commit-ready review of what's staged
fr crr --record <output> --model <id>       # record it before committing
git commit && git push                      # then a draft PR, with the spec as its description

git fetch origin && fr mrr                  # after pasting the current spec into the chat
# run the three printed commands, then record each result:
fr mrr --record <output> --brief <id>
fr gate open                                # READY or BLOCKED, and why

fr accept --finding F2 --reason "Unlikely and fails safe" --actor <developer's name>
fr first-use                                # only when the developer asks for it; not recorded
fr trr                                      # a cold TRR, when the developer asks
fr gate bots                                # once the pull request is ready
```

Three more commands:

- `fr status` shows the branch's reviews and findings.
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
    "intent": ["claude-opus-5-5"],
    "first-use": ["claude-opus-5-5-sandbox"]
  }
}
```

`first-use` may be left out; `fr first-use` uses its first model. Its models' commands use `{sandbox}` and nothing else from the checkout; review seats' commands may not use `{sandbox}`.

Field Report fills in these placeholders:

- `{prompt}`, `{output}` and `{repo}`, shell-quoted;
- `{model}`;
- `{diff}`, the read-only `git diff` command. A reviewer needs it only when a diff is too large (over about 300 KB) to put in the brief;
- `{sandbox}`, shell-quoted, for first-use only: a fresh temporary folder holding a clone of HEAD in its `repo` folder, left for the OS to clear.

Every printed command starts with `export FIELD_REPORT_REVIEW=1`, so a reviewer CLI's own Field Report hooks stay silent and don't capture the brief as the developer's words.

Adding a model or a new CLI is a config edit, not a code change. The command just has to run read-only and print text that contains the JSON verdict.

The example config ships read-only commands for:

- **Codex:** its read-only sandbox.
- **Claude Code:** only Read, Grep, Glob and the diff command, with no MCP servers.
- **Cursor:** through `fr-cursor-review`, which gives Cursor a temporary copy of the developer's Cursor settings that denies file writes, allows only `git diff --no-ext-diff`, `git show`, `git log`, `cat`, `head`, `tail`, `wc`, `grep` and `ls` (refusing git's `--output` and `--ext-diff`), and drops user-level MCP servers. Cursor's own sandbox stays off, because with it on, shell commands outside the allow list still run and can write files; the wrapper refuses `--sandbox enabled`. The real settings aren't changed.
- **Antigravity:** no git commands except the exact `{diff}` fallback, plus `cat`, `head`, `tail`, `wc`, `grep` and `ls`, with writes, edits and MCP denied. (Its deny patterns don't reliably stop flags like `git log --output`, so git is limited to that one exact command.) It reads the brief by path, so a long brief isn't cut off.

These limits are enforced by each CLI's own permission rules, so they are only as strong as those rules. `rg` is left out because `rg --pre` runs programs.

## Good practice

- **Use a different lab for each seat.** Three labs disagree more usefully than three models from one.
- **Rerun stale seats before the PR is marked ready, not on every push after.** Once it's ready, use CRR for fixes and bot feedback, and the developer asks for a final MRR when ready to merge. Until then the gate names the seats that didn't see the latest commit.
- **Fix real findings, and accept the rest deliberately.** Weigh each finding by how likely it is and how much it would hurt. An unlikely problem that fails safely is usually worth accepting with a reason, not worth new machinery.
- **The developer answers product questions.** When a reviewer raises one, the agent brings it to the developer in plain text, so the answer is captured. If the answer changes direction, the agent updates the spec in the pull request description.
- **Start new work on a new branch name.** Reviews belong to the branch name.
- **Test a new launch command on a small prompt first.** Reviewer CLIs differ in how they sandbox, prompt and print, and it's better to find out before a real review.
- **Ask for a TRR on large or long-running branches.** It's the review most likely to say what to cut.

## Reference

**Reviewer output.** A JSON object with:

- `verdict`: GO or NO_GO;
- `findings`, `unresolved` and `questions`: lists of strings;
- `resolved` and `stillPresent`: on a rerun, the IDs of the seat's earlier findings, each in one list or the other;
- `summary`;
- `scores`, five numbers from 0 to 100: `mergeReadiness`, `structuralRisk`, `implementationQuality`, `evidenceConfidence` and `outcomeConfidence`;
- `simplerPath`: the simpler shape the reviewer considered.

**Files.**

- State lives in `~/.local/state/field-report`: one log per project and branch, one log of the developer's captured messages per project, and each brief's prompt and raw output. `FIELD_REPORT_STATE_ROOT` moves it. Removing a project deletes its logs.
- Config lives in `~/.config/field-report/config.json`. `FIELD_REPORT_CONFIG` moves it.

**Hosts.**

| Host | Hook file | Skills folder |
|---|---|---|
| Codex | `~/.codex/hooks.json` | `~/.codex/skills` |
| Claude Code | `~/.claude/settings.json` | `~/.claude/skills` |
| Cursor | `~/.cursor/hooks.json` | `~/.cursor/skills` |
| Devin | `~/.config/devin/config.json` | `~/.config/devin/skills` |
| Antigravity | `~/.gemini/config/plugins/field-report/hooks.json` | `~/.gemini/config/plugins/field-report/skills` |

The SessionStart hook runs `~/.local/bin/fr hook session-start`. In a registered repository it adds one line of context saying Field Report is active, in the JSON shape that host expects. In an unregistered clone whose `origin` is a registered project's GitHub repository, the line says the clone isn't registered, names the projects for that repository, and gives the `fr project add` command. Anywhere else it prints `{}`, which hosts treat as nothing to add. The prompt-submit hook (`UserPromptSubmit`, or Cursor's `beforeSubmitPrompt`) runs `~/.local/bin/fr hook prompt-submit <host>` and adds the developer's message to the capture log in a registered repository; it skips host notices and prompts sent to subagents. Both always exit 0, and both stay silent when `FIELD_REPORT_REVIEW` is set; set it for any scripted run whose prompts aren't the developer's.

`fr --help` lists every command and flag.

## What not to rebuild

These are swings Field Report already made. Don't take them again.

- **No portfolio OS.** No workstreams, session identity or aliases, catch-up, heartbeats, checkpoints, holds, `fr commit`, in-repo snapshots, or a second issue tracker. Todos and plans live in the project's own homes; GitHub owns pull requests.
- **No git hook and no wrappers.** Don't put a review in a git hook, wrap `git commit` or `gh`, or answer a skipped review by closing "bypass" paths.
- **Named seats.** Don't collapse MRR into a generic panel, add eligibility rules to skip a seat, or bring back provider-failure records, substitution, court, 2-of-3, or hardcoded models. Models live in the developer's config.
- **Keep what was cut and had to come back.** Scores, exact-head evidence, the adversarial reviewer stance, MRR scope beyond the spec, durable MRR findings, fresh-context workers and developer-held product decisions each went once and returned. CRR findings staying out of the finding ledger is intentional. Don't hide scores when the gate is blocked, and don't put a live GitHub round-trip into working out the MRR target (its base and head).
- **No agent-written inputs in briefs.** No `fr decide`, notes, commit messages, purpose statements or plans in a brief: only fixed rubric text, the diff, the spec and the developer's captured messages. Don't add `fr question`; product questions go to the developer.
- **Don't rewrite reviewer output.** Ask the same reviewer to fix its format. Don't restore unrestricted `Bash(git *)` in a launch command.
- **No permission step before reviews.**
- **TRR stays unrecorded.** No TRR kind, findings, gate, or automatic size triggers.
- **One canonical skill source,** linked into every host. No host-specific copies.

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
