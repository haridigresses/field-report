# Field Report

Field Report gets a coding agent's work independently reviewed before the developer sees a pull request, and keeps a record of those reviews.

The reviewers are separate models, ideally from different labs. Each one starts fresh, with none of the author's conversation. Field Report writes each reviewer a brief, records what comes back, and tells the developer whether the branch is READY or BLOCKED, and why. The coding agent drives all of this through the `fr` CLI and the `field-report` skill. The developer answers product questions and decides what to accept.

What the developer asks for is taken from the developer's own words. In a registered repository, a small hook keeps each message the developer sends to the agent, so reviewers judge the change against what the developer said, not against the agent's account of it.

The agent can work in Claude Code, Codex, Cursor, Antigravity or Devin. Any CLI that can run without prompting and print text can be a reviewer.

## The reviews

| Review | When | Who reviews | Recorded? |
|---|---|---|---|
| **CRR**, commit-ready review | Before a commit worth keeping | One or two fresh reviewers, any model | Yes, against the staged tree |
| **MRR**, merge-ready review | Once before opening a PR, and again when the developer asks for a final review | A panel of seats, each filled by a model the developer chooses | Yes, against the commit |
| **TRR**, tabula rasa review | When the developer asks, or on a large branch | Three fresh agents asking "should this exist, and is it the simplest shape?" | No; it's advice for the developer |
| **BRR**, build-ready review | Before work that spans several PRs | The developer and the agent, through the `brr` skill | No; the result is a plan the developer signs off on |

An MRR seat is one question, answered by one model. There are four seats. The **panel** is the seats that decide READY; the developer's config picks them, and every MRR runs them:

- **correctness:** bugs, security, data integrity, error paths and tests. It reads the diff and the repository.
- **design:** whether each piece serves the developer's purpose for the branch, and is the simplest way to. It reads the diff, the repository and the purpose statement.
- **intent:** whether the change does what the developer asked, and only that. It reads the diff and the developer's captured messages.
- **first-use:** works out what the project is and tries to use it, from a fresh clone of the branch in a sandbox folder. It reports where it got stuck and what it had to guess. It doesn't see the diff.

The example config's panel is correctness, design and first-use; intent can join it, or run on request.

Before design runs, a separate model writes the branch's **purpose statement**: a few sentences on what the developer appears to want from this branch, and why, taken only from the developer's captured messages. The agent shows it to the developer as written, and the developer confirms or corrects it in a line. Later runs update the statement from the messages since, and the developer sees it again only when it changes. The statement heads the MRR results.

A reviewer returns GO or NO_GO, with findings, open questions and scores. In MRR, a NO_GO finding blocks until it's fixed and that seat reviews the fixed commit, or until the developer accepts it. For first-use, a finding is a problem a user would hit; matters of taste are notes. A CRR NO_GO blocks nothing: it's feedback for the commit, and only MRR decides READY.

## How it works

1. **Capture.** In a registered repository, the prompt hook adds each of the developer's messages to the project's log, with the time and branch. In Claude Code it also keeps the last kilobyte or so of the agent message being answered, so that a reply like "yes, do it" makes sense later. Other hosts keep the message alone. Notices that hosts inject as prompts, such as background-task results, are left out.
2. **Brief.** On a branch, `fr mrr` (or `fr crr`) writes one prompt file per reviewer. A review prompt holds the instructions and the exact diff under review, so reviewers never need to run git. On a full `fr mrr`, the purpose statement is briefed first and the seats on the next run. `fr` prints the command that launches each model, filled in from the developer's config.
3. **Review.** The agent runs those commands. Review seats run read-only; first-use runs in its sandbox. Each prints a JSON result as text.
4. **Record.** `fr mrr --record <output>` stores the result in the branch's log and gives each finding an id (`F1`, `F2`, …).
5. **Gate.** `fr gate open` says READY when every panel seat's latest review is a GO, or a NO_GO whose findings the developer accepted. A GO carries forward as the branch moves, so ordinary fixes don't need a new panel. `fr gate bots` also checks the pull request's CI results and unresolved review threads.

Agents learn the workflow from the `field-report` skill. When a session starts in a registered repo or one of its worktrees, a small hook tells the agent "Field Report is active here." Nothing is added to the repository itself, so teammates who don't use Field Report never see it.

## What it doesn't do

- **It doesn't run reviewers.** It prints the commands, and the agent runs them.
- **It doesn't block anything.** There are no git hooks and no wrappers around `git` or `gh`. READY and BLOCKED are information, so anyone can still commit, push or merge. The prompt hook never holds up a message.
- **It doesn't open or merge pull requests.** The skill tells agents to wait for the developer to ask.
- **It isn't CI.** It records model reviews; tests and CI run as before. `fr gate bots` only reads their results.
- **It keeps the developer's messages, not whole conversations.** Only messages sent in registered repositories are kept, along with the end of the agent message each one answers. Those messages, pastes included, are sent to whichever models the config names for the purpose statement and the intent seat. The other seats don't see them. Nothing is deleted automatically.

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
- links the skills (`field-report`, `brr`, `fr-grill-me`, `fr-ask-questions`) into every agent host whose CLI is on PATH or whose config folder exists;
- adds the hook entries for each host: one at session start, and one when the developer sends a message (Antigravity has no such event, so it gets only the first);
- copies an example config to `~/.config/field-report/config.json` if there isn't one;
- creates the state folder.

It also prints the PATH line to add if `~/.local/bin` isn't on PATH, and it refuses to overwrite anything that isn't Field Report's. Keep the clone where it is: the binaries and links point into it, and `git pull` updates Field Report.

Codex runs a new or changed hook only after it's trusted, so open `codex` and approve the hooks under `/hooks`.

The example config names more reviewer CLIs than most machines have. `fr doctor` warns about each one it can't find, and fails only when a panel seat (or, with design in the panel, the purpose list) has no model whose CLI is installed. Trim the config to the CLIs installed.

**To uninstall,** run `node scripts/uninstall.mjs`. It removes exactly what install added: the hook entries, the skill links into this clone and the two binaries. Add `--purge` to also delete the review history, the captured messages and the config.

## Usage

Register each repository once. Its worktrees are included.

```sh
fr project add myapp --repo ~/code/myapp --base main --github owner/myapp
```

Each project also says where agents should file follow-up todos and keep plans for multi-PR work: GitHub Issues and `docs/plans/` by default, or Linear, Notion or Ref (`--todos`, `--plans`, or the settings page). Field Report stores only these pointers; the todos and plans live in those tools.

A typical branch is below. The first `fr mrr` on a branch may only write the purpose statement; the seats come on a later run.

```sh
git add -p && fr crr                        # brief a commit-ready review of what's staged
fr crr --record <output> --model <id>       # record it before committing
git commit

git fetch origin && fr mrr                  # first, the purpose statement
fr mrr --record <output>                    # the agent shows the statement to the developer
fr mrr                                      # after the developer's reply: an update, or the seats
# run the printed commands, then record each result:
fr mrr --record <output> --brief <id>
fr gate open                                # READY, or BLOCKED and why

fr accept --finding F2 --reason "Unlikely and fails safe" --actor <developer's name>
fr gate bots                                # once the pull request is open
```

`fr mrr --seats intent` runs seats outside the panel, or reruns one seat after a fix. `--brr <plan path>` hands a plan the developer signed off to the purpose model.

Four more commands:

- `fr status` shows the branch's purpose statement, reviews and findings.
- `fr seats` shows the panel, each seat's models and the purpose models.
- `fr ui` opens a local settings page at `http://127.0.0.1:4177/settings` for models, seats and projects.
- `fr doctor` checks the install, the config, and that each seat's reviewer CLI is installed. It doesn't check that the model names work; a small test prompt does that.

## Choosing reviewers

The config lists each model with the shell command that launches it. Each seat then lists the models allowed to fill it; the first is the default and the rest are fallbacks. `panel` names the seats every MRR runs, and `purpose` lists the models that may write the purpose statement.

```json
{
  "schemaVersion": 2,
  "models": {
    "model-a": { "launch": "cd {repo} && FIELD_REPORT_REVIEW=1 some-cli --read-only --model {model} < {prompt} > {output}" },
    "model-b-sandbox": { "launch": "cd {sandbox} && FIELD_REPORT_REVIEW=1 other-cli --write-only-here --model model-b < {prompt} > {output}" }
  },
  "seats": {
    "correctness": ["model-a"],
    "design": ["model-a"],
    "first-use": ["model-b-sandbox"]
  },
  "panel": ["correctness", "design", "first-use"],
  "purpose": ["model-a"]
}
```

Field Report fills in these placeholders:

- `{prompt}`, `{output}`, `{repo}` and `{sandbox}`, shell-quoted;
- `{model}`;
- `{diff}`, the read-only `git diff` command. A reviewer needs it only when a diff is too large (over about 300 KB) to put in the brief.

`{sandbox}` is a temporary folder that only a first-use brief has. It holds a fresh clone of the branch in its `repo` folder, and Field Report deletes it once the review is recorded. Field Report won't print a command that uses `{sandbox}` for any other brief.

`FIELD_REPORT_REVIEW=1` tells Field Report's own hooks that this run is a reviewer, so a reviewer CLI started inside a registered repository doesn't have its brief kept as if the developer had written it. Every shipped command sets it, and a new command should too.

Adding a model or a new CLI is a config edit, not a code change. A review command just has to run read-only and print text that contains the JSON result.

The example config ships read-only commands for:

- **Codex:** its read-only sandbox.
- **Claude Code:** only Read, Grep, Glob and the diff command, with no MCP servers.
- **Cursor:** through `fr-cursor-review`, which gives Cursor a temporary copy of the developer's Cursor settings that denies file writes, allows only `git diff --no-ext-diff`, `git show`, `git log`, `cat`, `head`, `tail`, `wc`, `grep` and `ls` (refusing git's `--output` and `--ext-diff`), and drops user-level MCP servers. Cursor's own sandbox stays off, because with it on Cursor wrote files despite the deny rules. The real settings aren't changed.
- **Antigravity:** no git commands except the exact `{diff}` fallback, plus `cat`, `head`, `tail`, `wc`, `grep` and `ls`, with writes, edits and MCP denied. (Its deny patterns don't reliably stop flags like `git log --output`, so git is limited to that one exact command.) It reads the brief by path, so a long brief isn't cut off.

And sandbox commands for first-use, for the two CLIs whose own sandboxes held in testing:

- **Codex:** `workspace-write` with the sandbox folder as its workspace, `/tmp` and `$TMPDIR` excluded, and network on. Its OS sandbox blocks writes anywhere else, including the real repository.
- **Claude Code:** its OS sandbox for shell commands, with no retry outside it and network on; file edits only inside the sandbox folder; and none of the developer's own Claude settings, which could otherwise widen what it may write.

The first-use sandbox limits where the model can write, not what it can read, and network is on. The repository's own install scripts run inside it with read access to the developer's home folder, as they would for any new user.

These limits are enforced by each CLI's own permission rules, so they are only as strong as those rules. `rg` is left out of the read-only commands because `rg --pre` runs programs.

## Good practice

- **Use a different lab for each seat.** Different labs disagree more usefully than models from one.
- **Run MRR once before the PR, not on every push.** A GO carries forward. Use CRR for fixes and bot feedback, and the developer asks for a final MRR when ready to merge.
- **Fix real findings, and accept the rest deliberately.** Weigh each finding by how likely it is and how much it would hurt. An unlikely problem that fails safely is usually worth accepting with a reason, not worth new machinery.
- **The developer answers product questions.** The agent asks them in the conversation, in plain text, so the answers are captured and reach later reviews.
- **Start new work on a new branch name.** Reviews and purpose statements belong to the branch name.
- **Test a new launch command on a small prompt first.** Reviewer CLIs differ in how they sandbox, prompt and print, and it's better to find out before a real review.
- **Ask for a TRR on large or long-running branches.** It's the review most likely to say what to cut.

## Reference

**Reviewer output.** A JSON object with:

- `verdict`: GO or NO_GO;
- `findings`, `unresolved` and `questions`: lists of strings;
- `summary`;
- `scores`, five numbers from 0 to 100: `mergeReadiness`, `structuralRisk`, `implementationQuality`, `evidenceConfidence` and `outcomeConfidence`;
- `simplerPath`: the simpler shape the reviewer considered.

The purpose model returns `{"briefId": "…", "statement": "…"}`, with `statement` null when the statement is unchanged.

**Files.**

- State lives in `~/.local/state/field-report`. It holds one log per project and branch (briefs, reviews, purpose statements and acceptances), one log of captured messages per project, each brief's prompt and raw output, and first-use sandboxes while they run. `FIELD_REPORT_STATE_ROOT` moves it.
- Config lives in `~/.config/field-report/config.json`. `FIELD_REPORT_CONFIG` moves it.

**Hosts.**

| Host | Hook file | Message event | Skills folder |
|---|---|---|---|
| Codex | `~/.codex/hooks.json` | `UserPromptSubmit` | `~/.codex/skills` |
| Claude Code | `~/.claude/settings.json` | `UserPromptSubmit` | `~/.claude/skills` |
| Cursor | `~/.cursor/hooks.json` | `beforeSubmitPrompt` | `~/.cursor/skills` |
| Devin | `~/.config/devin/config.json` | `UserPromptSubmit` | `~/.config/devin/skills` |
| Antigravity | `~/.gemini/config/plugins/field-report/hooks.json` | none | `~/.gemini/config/plugins/field-report/skills` |

The session-start hook runs `~/.local/bin/fr hook session-start`. In a registered repository it adds one line of context saying Field Report is active, in the JSON shape that host expects. Anywhere else it prints `{}`, which hosts treat as nothing to add.

The message hook runs `~/.local/bin/fr hook prompt-submit <host>`. In a registered repository it appends the message to the project's log; it skips messages that start with a tag such as `<task-notification>`, which hosts use for their own notices. It answers `{}` (Cursor: `{"continue":true}`), so the message always goes through.

Both hooks always exit 0, and both do nothing when `FIELD_REPORT_REVIEW` is set.

`fr --help` lists every command and flag.

## License

MIT; see [LICENSE](LICENSE). Two adapted skills keep their own licenses: `skills/fr-grill-me` (MIT, Matt Pocock) and `skills/fr-ask-questions` (CC BY-SA 4.0, Trail of Bits).
