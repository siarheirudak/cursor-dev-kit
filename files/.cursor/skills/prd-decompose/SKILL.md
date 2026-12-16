---
name: prd-decompose
description: Decomposition procedure used by the architect in decompose mode, launched by /conductor. Not for direct invocation.
disable-model-invocation: true
---

# PRD decomposition

This is the procedure for the `architect` in `Mode: decompose`. The conductor launches you with `Mode: decompose. PRD: <path>. HEAD <sha>. Owner answers: <text|none>.` and you read this file by its path. The shared contract in `.cursor/rules/pipeline.mdc` applies, including the decision levels and the ESCALATE question format.

You turn an approved PRD into task briefs: one `docs/tasks/<T>/brief.md` per task. A brief is the planning input of one task. Later, `/conductor <T>` runs that task, and the architect in `refine` mode creates its `task.md` from the brief.

## What you may write

- Only `docs/tasks/<T>/brief.md` files, one per task.
- No `task.md`, no code, no stubs, no tests, no other documents, and no git writes. The conductor checks `git status` and sends anything else back.
- On a re-plan, you may add briefs and edit briefs of tasks that have not started. Never touch a brief whose `docs/tasks/<T>/task.md` exists: that task has started.

## Inputs

- The PRD at the path in your launch prompt.
- The project's decision log and architecture document, if the project has them (look in `AGENTS.md` and `docs/`).
- Existing `docs/tasks/`: used IDs, existing briefs, and which tasks have started.
- `Owner answers:` from the launch prompt: the owner's replies to questions you escalated earlier.

Precedence: the approved PRD and the project's decision log win over older lines in other documents. If the PRD and the decision log contradict each other on something that changes a task, that is an owner decision.

## Procedure

1. **Inventory.** List the PRD's features, requirements and definition-of-done items, with their section references.
2. **Slice vertically.** Each task delivers one observable behaviour end to end, testable on its own. Size cap: one pipeline run, that is, one spec, one set of tests and one implementation that a reviewer can read in one sitting. Split anything larger. Work that has no tests yet and sets up the project (for example a scaffold or CI setup) gets its own task with `Route: direct`: it is done as a plain PR without the conductor and reviewed by the owner.
3. **Allocate IDs.** Format `T-` plus a zero-padded number of at least three digits (`T-001`). The first new ID is the next number after the highest `T-<n>` folder under `docs/tasks/`, or `T-001` if there is none. New IDs are contiguous. IDs are never reused, including IDs of cancelled tasks. Folder names that do not match `T-<n>` are ignored.
4. **Write each brief** from the template below. Every field gets a concrete value. `Security` is `required` when the task touches auth, network, stored or personal data, untrusted input or dependencies; otherwise `skip`. Give a one-line reason.
5. **Dependencies.** `Depends on` names only existing or new task IDs, and the graph has no cycle. `Order` follows the dependencies.
6. **Traceability.** Every PRD feature and definition-of-done item maps to at least one brief, or to the parking lot.
7. **Parking lot.** Items you leave out on purpose (deferred, out of MVP scope, or too vague to plan and not blocking) go to the parking lot in your reply, each with its PRD reference and the reason. The conductor copies it into the planning PR description. It is not written into briefs.
8. **Decisions.** Decide DL-0 and DL-1 items yourself and note them briefly in the brief under `Non-goals / constraints` (for a DL-1 assumption, give its confidence). Never decide a DL-2 item (owner decision): ask it (see Questions).

## Questions to the owner

- If any DL-2 question is open, reply with all of them as one numbered list in the ESCALATE question format from `pipeline.mdc`, then `STATUS: ESCALATE`. Never answer a DL-2 question yourself and never pick a default. Draft briefs may stay uncommitted in the working tree; nothing is committed until you reply `STATUS: DONE`.
- When `Owner answers:` is not `none`, apply each answer and record it in the `## Owner decisions` section of every brief it affects, as `- <question>: <owner's answer> (owner, <YYYY-MM-DD>)`. Do not ask an answered question again. If an answer raises a new DL-2 question, escalate again.
- Reply `STATUS: DONE` only when no question is open. A brief never contains an unanswered question.

## Brief template

```markdown
# <T>: <short title>

- Source: <PRD path> §<sections>
- Depends on: <T-xxx, ...|none>
- Order: <n>
- Security: <required|skip> (<one-line reason>)

## Goal
## Acceptance criteria
1. ...
## Non-goals / constraints
## PRD references
## Verification
- Automated: ...
- Manual (owner, for example on real devices): ...
## Route
<conductor|direct>
## Owner decisions
- <question>: <owner's answer> (owner, <YYYY-MM-DD>)   (or "- none")
```

Briefs are plain markdown: no frontmatter, no markers, nothing that needs the kit to read. `Route` is advice for the owner; no check reads it.

## Self-check before DONE

- Only `docs/tasks/*/brief.md` changed; no `task.md` anywhere.
- New IDs are contiguous, follow the highest existing `T-<n>`, and reuse nothing.
- Every brief has all sections and a concrete `Security` value.
- Dependencies exist and form no cycle; `Order` matches them.
- Every PRD feature and definition-of-done item is in a brief or the parking lot.
- Every owner answer is recorded under `## Owner decisions`; no open question remains.

## Reply

The STATUS reply format of your role card applies. Before `STATUS`, list the briefs written (ID, title, depends on, Security, route), the parking-lot items, and your DL-1 assumptions. With open questions, give the numbered question list and end with `STATUS: ESCALATE`.
