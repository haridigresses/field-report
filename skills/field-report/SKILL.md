---
name: field-report
description: Write a short spec before building, then get the branch reviewed before its pull request is marked ready, and record the reviews with fr. Covers the spec and its drift check, CRR before commits, the three-seat MRR, TRR on request, weighing findings, product questions, multi-PR plans, and bots and CI. Use when a session says Field Report is active, or the developer mentions Field Report, a spec, CRR, MRR or TRR.
---

# Field Report

> The developer owns product requirements, scope and one-way decisions. Agents never invent or silently assume them: when something isn't specified, say so, recommend an answer, and ask. Before a decision, the building agent and the reviewers pressure-test it: challenge unclear or overbuilt directions and surface tradeoffs. After it, build what was decided, and reopen it only with new information.

An unanswered product question means the branch isn't ready, whatever the gate says. `fr` doesn't check this; you do.

Field Report records that the work on the current branch was reviewed. `fr` writes review briefs, prints the command that launches each reviewer, records what the reviewers return, and says READY, CARRIED or BLOCKED with the reasons. You run the reviewers. The gate is information for you and the developer; it doesn't stop anything.

Everything is keyed to the repository and the current branch. Worktrees of a registered repository share its project. If `fr status` says no project matches this checkout, the repository doesn't use Field Report; leave it alone unless the developer asks you to register it with `fr project add`.

In a registered repository, a prompt hook keeps each message the developer sends, word for word, with the end of the message of yours it answers where the host provides it. The intent seat reads those messages, not your summaries of them. Ask the developer questions in plain text in the conversation, not through a question dialog or form, so the question and the answer are both captured.

## Spec first

Before building, write a short spec: the problem, the proposed solution, basic acceptance criteria, and non-goals if needed. Size it to the work; a small fix gets a few lines. Put in it only what the developer asked for or decided, and mark anything you'd be assuming as a question with your recommended answer.

The developer approves the spec in chat. That review is the check against invented requirements, so don't start building until they have approved it.

Once the first commit is pushed, open a draft pull request yourself, with the spec as its description. Keep the description current: when direction changes, update the spec there and tell the developer what changed. Reviewers read the description of the branch's open pull request as the spec. Post review results and other notes as pull request comments, not in the description.

## The reviews

**CRR (commit-ready review)**, before a commit you intend to keep. Stage the change and run `fr crr`. Any model works; a fast or local one is fine. Each brief records one review, so for a second reviewer run `fr crr` again with a different `--model` (running it again with the same model hands back the same open brief). Record each result with `fr crr --record <output>` before you `git commit`: the brief belongs to the staged tree on the current HEAD, and the commit moves HEAD. If you fix findings, restage and brief the new tree. Then commit. WIP commits and amends are your call. CRR shows up in `fr status` and never affects the gate.

**MRR (merge-ready review)**, before the pull request is marked ready for review. Fetch `origin` so `origin/<base>` is current. First, the drift check: paste the current spec, the pull request description as it reads now, into the chat so the developer can see whether it drifted from what was built. Then run `fr mrr`. It briefs three seats:

- **correctness**: bugs, security, data integrity, error paths, tests;
- **design**: the TRR questions, asked of the diff against the spec (PR description): is anything overbuilt or assumed, and is this the simplest shape?
- **intent**: whether the diff does what the spec and the developer's own messages ask, and only that.

A brief holds only fixed rubric text, the diff, the spec and the developer's captured messages, plus, on a rerun, the seat's own earlier findings. Correctness gets neither the spec nor the messages; design gets the spec; intent gets both. `fr mrr` names the pull request it read the spec from. With no open pull request, or one with no description, the briefs say there is no spec; if `gh` fails, `fr` also warns.

**First-use** is a fourth seat that runs only when the developer asks for it: `fr mrr --seats first-use`. It tries the project at HEAD for its purpose in a sandbox clone, and reports where a new user would get stuck. Once it has run, its NO_GO blocks like any other until it's fixed or accepted; it never needs a rerun just because HEAD moved.

`fr mrr --seats <seat,...>` runs any subset, such as one seat after a fix.

Record each seat's result, then check `fr gate open`:

- **READY**: every seat has reviewed HEAD.
- **CARRIED**: a seat is relying on an earlier commit's review. The gate names the seat and how many lines changed since. Before the pull request is ready, rerun those seats, or, if the developer decides the change since is too small to matter, record their decision with `fr skip --actor <their name>`. A skip turns CARRIED into READY for that HEAD only, and records the carried seats and the lines changed since each. Record it only when the developer said so.
- **BLOCKED**: a seat is missing, a NO_GO is open, or the checkout doesn't match. The gate still names any carried seats, so you know what to rerun once the block is fixed.

How seats work:

- A seat reviews each exact HEAD once. A second look at the same code is not a way to turn a NO_GO into a GO.
- A NO_GO blocks until that seat reviews a newer HEAD after the fix (`fr mrr --seats <seat>`), or until the developer accepts the finding.
- A seat's rerun brief lists its open findings by ID. The reviewer must account for each one as resolved or still present, so a GO can't silently drop one.
- Reviewer questions are printed with the gate. A question that needs the developer goes to them; until they answer it, the branch isn't ready.

After the first full panel, keep using CRR through feature work and bot fixes. HEAD moving is not a reason to rerun MRR. Once the pull request is ready, the gate turning CARRIED during bot and CI fixes is expected: do nothing about it until the developer asks for a final MRR. If the change since the last panel looks too small to matter, say so and let the developer decide; diff size is a rough proxy for risk, not the test.

**TRR (tabula rasa review)** is an unrecorded second opinion on whether the shape is right. Run it when the developer asks, or suggest it on a long or complex branch (ten or more commits, or thousands of lines, as rough signs) and wait for a yes. `fr trr` writes a fully cold brief, the rubric and the diff only, and prints a launch command for each panel seat's default model. Give the reviewers nothing else: not the conversation, the spec, the MRR findings, or the history of the branch. Present the writeups under their own heading, each with its stay-or-rebuild call. Cuts the developer accepts become new commits with CRR as usual. A TRR doesn't call for an MRR; if the developer asked for both, run them side by side.

## Launching a reviewer

Each brief prints a prompt file, an output path, and, for a configured model, a launch command. Review prompts carry the diff itself, so reviewers don't need git; only a diff over about 300 KB is left out, in which case `fr` says so and the prompt gives the `git diff` command instead. Run the launch command as printed. Or hand the prompt file to a fresh subagent of your own host with no MCP servers and none of this conversation. For CRR any model will do. For MRR a subagent fills the seat only if it runs a model listed for that seat (`fr seats`); otherwise use the launch command.

First-use is different: its brief comes with a sandbox folder holding a fresh clone of HEAD, and its launch command lets the model write only inside that folder. Run it with the printed command, never a subagent of your own, which would run with your permissions. `fr` removes the folder once the review is recorded.

Record the raw output with `fr crr --record <file>` or `fr mrr --record <file>`, adding `--model <id>` when the model that ran isn't the one the brief named; Field Report records the model that ran and refuses an MRR model the seat doesn't list. Pass `--brief <id>` when several briefs are open; Field Report otherwise finds the open brief for this branch and HEAD.

If a seat's default model can't start, brief the next model that `fr seats` lists for that seat with `fr mrr --seats <seat> --model <id>`. A seat has one live MRR brief: any new brief for it (another model, a new HEAD, changed findings) voids the earlier open one, which can no longer be recorded. Only listed models fill a seat; adding one is the developer's config edit (`fr ui`, or the config file). Once a reviewer has returned a result, record that result rather than trying another model. If a run hangs or returns something the recorder can't read, retry or resume that same reviewer.

Record the output as the reviewer wrote it. If it is malformed, ask the same reviewer to fix the format; editing a verdict or finding yourself would make the record meaningless.

Reviews don't need the developer's permission. If a host's auto-approval blocks a review command, retry it or ask the developer to allow it.

## Weighing findings

Weigh each finding by how likely it is to happen and how much it would hurt if it did. Fix the real ones on a new commit and rerun that seat. An unlikely edge that fails safely usually doesn't deserve new machinery: bring it to the developer, say when it would actually occur and what it would cost, and let them decide. When the developer accepts it, record that with `fr accept --finding <F-id> --reason "<why>" --actor <who>`, naming the person who accepted.

Ask whether each piece of the change should exist before polishing it. A finding whose fix would add a new mechanism is often better answered by removing something, or by asking the developer whether the mechanism is wanted at all.

## Questions that belong to the developer

Product behavior, domain facts, scope, data that people depend on, and one-way decisions belong to the developer. Code, schema, tests, reviewer agreement and earlier agent-written docs show what was built, not what the developer wants. When a fix would change behavior, describe one concrete case first: what happens today, what would happen after, and which instruction from the developer says so. If nothing does, ask, with a recommended answer, and carry on with independent work meanwhile.

Reuse decisions the developer has already made without asking again. When a reviewer returns a question, take it to the developer rather than answering it yourself.

## Implementation workers

Keep one owner for the branch. When you hand work to an implementation worker, launch it as a fresh subagent with a bounded slice and none of your conversation, and verify what it returns. A worker never settles a product question: if one comes up, it comes back to you, and you take it to the developer.

## Multi-PR work

For work that spans several pull requests, write the plan in the project's plan home (`fr project list` shows it): the outcome, non-goals, the approach, the pull requests in order, and the open questions with your recommended answers. The developer approves it in chat before you build. Each pull request still gets its own spec as its description, and that description links to the plan. If a pull request shows the plan is wrong, update the plan and tell the developer before continuing.

## Pull requests, bots and CI

The draft pull request carries the spec from the first push. When `fr gate open` says READY, mark it ready for review yourself; not before. Merging is the developer's call, and happens only when they ask.

Once the pull request is ready, give its review bots time to post; some review every push, others only on open or on request. `fr gate bots` lists failing or missing CI checks and unresolved review threads. For each bot comment, fix it or reply with why not, then resolve the thread. A thread with a comment from a person is theirs to resolve: fix or reply, and leave it open for them. An empty check list means CI hasn't been seen, not that it passed. Before calling a failure a flake, read the failing job's log. If it is still borderline, one seated model's opinion is a reasonable tiebreaker.

Reviews stay with the branch name, so start new work on a new branch name.

## Housekeeping

- `fr status`: CRR and MRR for this branch.
- `fr seats`: which models fill each seat. `fr ui`: the settings page for models and projects.
- `fr project list`: each project's base branch, and where its todos and plans live. File follow-ups there; the todo list is visible to the team, so keep it to real ones.
- `fr doctor`: checks the install, the config and each launch command.
