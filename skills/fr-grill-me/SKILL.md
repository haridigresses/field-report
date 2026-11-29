---
name: fr-grill-me
description: Interview the user relentlessly about a Field Report plan, architecture review, audit, or BRR/MRR/TRR/CRR design decision, one question at a time with a recommended answer each, until you share an understanding. Use when the user says "grill me", asks to stress-test a plan, or a BRR reaches its directional sign-off.
---

<!-- From Matt Pocock's skills (https://github.com/mattpocock/skills), with one Field Report line added at the end. MIT License, Copyright (c) 2026 Matt Pocock; full notice in LICENSE beside this file. -->

# Grill me

Interview me relentlessly about every aspect of this plan until we reach a shared understanding. Walk down each branch of the design tree, resolving dependencies between decisions one-by-one. For each question, provide your recommended answer. Ask the questions one at a time. If a question can be answered by exploring the codebase, explore the codebase instead.

On a Field Report branch, record each settled user answer by quoting the user's words verbatim with `fr decide "<exact user quote>"` so review briefs carry it. During a BRR, write the answers in the plan's Decisions section as well.
