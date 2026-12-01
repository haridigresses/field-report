# Spec-first builds and a three-seat MRR

## Problem

* The current FR and MRR machinery produce reasonable reviews, but they keep falling into one failure: the builder invents a requirement or an assumption.
* An invented assumption then poisons MRR and TRR, because it biases the reviewers.
* #54 captured the developer's messages to fix this, but the check came too late. We want to catch it earlier, before failed MRR cycles are wasted.
* Several safeguards from two weeks ago were weakened along the way. The biggest are developer-owned product decisions and exact-head READY.

## Proposed solution

* **Spec first.** Before building, the agent writes a short spec: the problem, the proposed solution, basic acceptance criteria, and non-goals if needed. It's sized to the work.
  * The developer approves it in chat. That review is the check against invented requirements.
  * Once the first commit is pushed, the spec becomes the draft PR's description, and the agent keeps it current if direction changes.
  * For multi-PR work, the plan goes in the project's plan home, and each PR's description links to it.
* **Drift check.** At MRR time, the agent pastes the current spec back into the chat, so the developer can see whether it drifted.
* **Product decisions belong to the developer.** This goes at the top of the skill:
  > The developer owns product requirements, scope and one-way decisions. Agents never invent or silently assume them: when something isn't specified, say so, recommend an answer, and ask. Before a decision, the building agent and the reviewers pressure-test it: challenge unclear or overbuilt directions and surface tradeoffs. After it, build what was decided, and reopen it only with new information.

  The skill says an unanswered product question means the branch isn't ready. `fr` doesn't enforce this.
* **MRR panel.** Three fixed seats:
  * **correctness**, as before;
  * **design**, which asks the TRR questions against the diff and the approved spec;
  * **intent**, which compares the diff against the spec and the developer's messages.

  First-use runs only when asked for. When it runs, its NO_GO blocks until it's fixed or accepted.
* **No agent-written inputs in briefs.** `fr decide`, `--notes`, commit messages and `--brr` all go. A brief contains only the fixed rubric, the diff, the spec and the developer's messages.
* **`fr trr`** writes a fully cold TRR brief (the rubric and the diff only) and prints a launch command for each seat's default model in the MRR config. It's a multi-model panel, not recorded, run when the developer asks.
* **Gate.**
  * READY: every seat has reviewed HEAD.
  * CARRIED: a seat is relying on an earlier commit's review. The gate names the seat and how many lines changed since.
  * BLOCKED: otherwise.
  * A skipped rerun is recorded with the developer's name and turns CARRIED into READY for that HEAD only.
  * The PR is marked ready for review only when the gate says READY.

## Decisions and tradeoffs

* **Design sees the approved spec; `fr trr` stays fully cold.** The spec is now something the developer approved, not the agent's framing. Giving it to design stops "is this piece needed?" findings on things the developer asked for. The cold, multi-model view lives in `fr trr`, which is what gives it a purpose of its own.
* **Intent doesn't check the spec against the messages.** The developer's review of the spec before the build does that job, along with the drift check at MRR. Rerunning intent when the spec changes is skipped: a change of direction comes with new code, and so with a new HEAD.
* **The fixed panel drops the `panel` setting.** Main's configs keep loading, so no hard cut is needed. `--seats` still runs a subset on request.
* **The reply tail goes to every host that exposes its transcript**, not just Claude Code. Where a host doesn't, the brief says so. A bare "sure" is meaningless without the question it answers.

## Restored from two weeks ago

* The "What not to rebuild" list, updated for the current design.
* The adversarial reviewer stance: try to falsify the change, and treat the spec as context, not a limit on what to look at.
* Durable findings: each reviewer accounts for every prior finding ID, as resolved or still present. A GO can't silently drop one.
* Implementation workers run as fresh subagents with a bounded slice and none of the owner's conversation. A worker never settles a product question.
* Decisions the developer has already made are reused without asking again.

## Non-goals

* `fr` doesn't check spec approval, block on product questions, or open or edit PRs.
* There's no purpose model, no separate BRR skill, and no intent rerun on a spec change.
* Reviewers aren't pointed to the repo's `merge-ready-review.md`. Field Report owns merge quality now.

## Implementation notes

* #54 closes. This starts fresh from main and reuses the parts of #54 that held up in review:
  * the capture hook, `FIELD_REPORT_REVIEW`, and the host-notice and subagent filters;
  * `--seats`;
  * the first-use sandbox.
* `fr` reads the description of the branch's open PR only. With no PR, intent works from the messages and its brief says so. If `gh` fails, `fr` warns and carries on.
* Review results and switch-over notes go in PR comments, not the description.
* Install removes the old `brr` skill link.
* Old `decision` entries in branch logs are ignored.
