---
name: field-report
description: Get the current branch reviewed before a pull request and record the reviews with fr. Covers CRR before commits, MRR before a PR (purpose statement, then the panel), TRR and BRR on request, weighing findings, product questions, and bots and CI. Use when a session says Field Report is active, or the developer mentions Field Report, CRR, MRR, TRR or BRR.
---

# Field Report

Field Report records that the work on the current branch was reviewed. `fr` writes review briefs, prints the command that launches each reviewer, records what the reviewers return, and says READY or BLOCKED with the reasons. You run the reviewers. READY and BLOCKED are information for you and the developer; they don't stop anything.

Everything is keyed to the repository and the current branch. Worktrees of a registered repository share its project. If `fr status` says no project matches this checkout, the repository doesn't use Field Report; leave it alone unless the developer asks you to register it with `fr project add`.

In a registered repository, a prompt hook keeps each message the developer sends, word for word, with the end of the message of yours it answers where the host provides it. Those messages are the record of what the developer asked for and decided. The purpose model and the intent seat read them; they don't read your summaries of them.

## The reviews

**CRR (commit-ready review)**, before a commit you intend to keep. Stage the change and run `fr crr`. Any model works; a fast or local one is fine. Each brief records one review, so for a second reviewer run `fr crr` again with a different `--model` (running it again with the same model hands back the same open brief). Record each result with `fr crr --record <output>` before you `git commit`: the brief belongs to the staged tree on the current HEAD, and the commit moves HEAD. If you fix findings, restage and brief the new tree. Then commit. WIP commits and amends are your call. CRR shows up in `fr status` and never affects `fr gate open`.

**MRR (merge-ready review)**, before a pull request is opened. Fetch `origin` so `origin/<base>` is current, then run `fr mrr`. The developer's config picks which seats run by default (the panel; `fr seats` shows it). The seats are:

- **correctness**: bugs, security, data integrity, error paths, tests;
- **design**: whether each piece serves the developer's purpose for the branch, and is the simplest way to;
- **intent**: whether the change does what the developer asked in their own messages, and only that;
- **first-use**: tries the project at HEAD for its purpose in a sandbox, and reports where a new user would get stuck.

`fr mrr --seats <seat,...>` runs other seats for one run. The gate still judges the panel, so a panel seat left out shows as missing.

**The purpose statement comes first** on a full `fr mrr` that runs design. `fr mrr` briefs a purpose model, which writes or updates the statement from the developer's captured messages; add `--brr <plan path>` when the work comes from a BRR plan the developer signed off. Record it with `fr mrr --record <output>`. When the statement is new or changed, `fr` prints it. Show it to the developer exactly as printed, with nothing added and no summary, and wait for their reply. Their reply is captured like any other message. Then run `fr mrr` again: the purpose model reads the reply and either keeps the statement or updates it. Once it is unchanged, the next `fr mrr` briefs the seats, and design gets the statement. If no messages are captured for the repository, there is no purpose step, and `fr` says so.

Record each seat's result, then check `fr gate open`. How the gate reads the seats:

- A seat reviews each exact HEAD once. A second look at the same code is not a way to turn a NO_GO into a GO.
- A seat's GO on HEAD or an earlier commit of this branch carries forward. The READY line names the seats that have not seen HEAD. Before a pull request is open, rerun those seats so every seat has reviewed HEAD before you open it. Once the pull request is open, carried GOs are fine.
- A NO_GO blocks until that seat reviews a newer HEAD (`fr mrr --seats <seat>` after the fix; its brief lists its own open findings to verify) or until the developer accepts the finding.
- Reviewer questions are printed with the gate and don't block it. A question that genuinely needs the developer still matters: until they answer it, don't treat the branch as ready or open a pull request.

After the first full panel, keep using CRR through feature work and bot fixes. HEAD moving is not a reason to rerun MRR. Run the panel again when the developer asks for a final MRR. If the change since the last panel looks too small to matter, say so and let the developer decide; diff size is a rough proxy for risk, not the test.

**TRR (tabula rasa review)** is an unrecorded second opinion on whether the shape is right. Run it when the developer asks, or suggest it on a long or complex branch (ten or more commits, or thousands of lines, as rough signs) and wait for a yes. Launch three fresh agents on three different models from `fr seats`, each through its read-only launch command (not a first-use command, which needs a `{sandbox}`), with a prompt file holding this text followed by the diff itself (`git diff --no-ext-diff --no-textconv <base> <head> --` appended to the file), so the reviewers never need to run git. Give them nothing else: not the conversation, not the MRR findings, not the history of the branch.

```
Independently assess the exact diff below as if you had never seen the branch, the author's conversation, or prior reviews. You don't need to run git; read any file in the checkout for context.
Do not review correctness, tests, or security except where they exist only to support unjustified machinery.
1. Is any of this overengineering, or variance in product assumptions the developer did not specify or request?
2. Is this the simplest possible shape of implementation?
3. If you came into this in a vacuum, what would you slash / simplify / streamline, where the juice is not worth the squeeze, or a product decision is unnecessary and adds cruft or layers of logic that are not justified?
4. For that simpler shape: stay on this branch, or rebuild? Say which, and why. Stay on this branch only if the current commits can be edited into that shape. Call for a rebuild if the accumulated mechanism should be discarded and started over.
Separate blockers-to-slash from optional taste. Do not invent product decisions.
```

Present the three writeups under their own heading, each with its stay-or-rebuild call. Cuts the developer accepts become new commits with CRR as usual. A TRR doesn't call for an MRR; if the developer asked for both, run them side by side.

**BRR (build-ready review)** is for work that spans several pull requests. Follow the `brr` skill.

## Launching a reviewer

Each brief prints a prompt file, an output path, and, for a configured model, a launch command. Review prompts carry the diff itself, so reviewers don't need git; only a diff over about 300 KB is left out, in which case `fr` says so and the prompt gives the `git diff` command instead. Run the launch command as printed. Or hand the prompt file to a fresh subagent of your own host with no MCP servers and none of this conversation. For CRR any model will do. For MRR and the purpose statement, a subagent fills the seat only if it runs a model listed for it (`fr seats`); otherwise use the launch command.

First-use is different: its brief comes with a sandbox folder holding a fresh clone of HEAD, and its launch command lets the model write only inside that folder. Run it with the printed command rather than a subagent of your own, which would run with your permissions. `fr` removes the folder once the review is recorded.

Record the raw output with `fr crr --record <file>` or `fr mrr --record <file>`, adding `--model <id>` when the model that ran isn't the one the brief named; Field Report records the model that ran and refuses an MRR model the seat doesn't list. Pass `--brief <id>` when several briefs are open; Field Report otherwise finds the open brief for this branch and HEAD.

If a seat's default model can't start, brief the next model that `fr seats` lists for that seat with `fr mrr --seats <seat> --model <id>`; for the purpose statement, `fr mrr --model <id>`. Only listed models fill a seat; adding one is the developer's config edit (`fr ui`, or the config file). Once a reviewer has returned a result, record that result rather than trying another model. If a run hangs or returns something the recorder can't read, retry or resume that same reviewer.

Record the output as the reviewer wrote it. If it is malformed, ask the same reviewer to fix the format; editing a verdict, a finding or a purpose statement yourself would make the record meaningless.

Reviews don't need the developer's permission. If a host's auto-approval blocks a review command, retry it or ask the developer to allow it.

## Weighing findings

Weigh each finding by how likely it is to happen and how much it would hurt if it did. Fix the real ones on a new commit and rerun that seat. An unlikely edge that fails safely usually doesn't deserve new machinery: bring it to the developer, say when it would actually occur and what it would cost, and let them decide. When the developer accepts it, record that with `fr accept --finding <F-id> --reason "<why>" --actor <who>`, naming the person who accepted.

Ask whether each piece of the change should exist before polishing it. A finding whose fix would add a new mechanism is often better answered by removing something, or by asking the developer whether the mechanism is wanted at all.

## Questions that belong to the developer

Product behavior, domain facts, scope, data that people depend on, and one-way decisions belong to the developer. Code, schema and earlier agent-written docs show what was built, not what the developer wants. When a fix would change behavior, describe the concrete case first: what happens today, what would happen after, and which instruction from the developer says so. If nothing does, ask, with a recommended answer, and carry on with independent work meanwhile.

Ask in plain text in the conversation, not through a question dialog or form, so the question and the developer's answer are both captured. When a reviewer returns a question, take it to the developer rather than answering it yourself.

Reviews and purpose statements stay with the branch name, so start new work on a new branch name.

## Pull requests, bots and CI

Opening and merging pull requests are the developer's call, and merging happens only when they ask. Don't open a pull request until `fr gate open` is READY. If the developer asks for one before that, run MRR first or tell them it hasn't run; skip it only if they say so.

Once a pull request is open, give its review bots time to post; some review every push, others only on open or on request. `fr gate bots` lists failing or missing CI checks and unresolved review threads. For each bot comment, fix it or reply with why not, then resolve the thread. A thread with a comment from a person is theirs to resolve: fix or reply, and leave it open for them. An empty check list means CI hasn't been seen, not that it passed. Before calling a failure a flake, read the failing job's log. If it is still borderline, one seated model's opinion is a reasonable tiebreaker.

## Housekeeping

- `fr status`: the purpose statement, CRR and MRR for this branch.
- `fr seats`: the panel, which models fill each seat, and the purpose models. `fr ui`: the settings page for models and projects.
- `fr project list`: each project's base branch, and where its todos and plans live. File follow-ups there; the todo list is visible to the team, so keep it to real ones.
- `fr doctor`: checks the install, the config and each launch command.
