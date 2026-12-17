# cursor-dev-kit guide

This guide explains how to work with the kit. It is written for anyone who drives it: a person in Cursor, a chat bot, or a Cloud Agent started by a bot. The kit does not care who drives it, so the steps are the same for everyone. Exact details (every role, stage, command and gate check) are in [reference.md](reference.md). The short start is in the [README](../README.md#getting-started).

## 1. What the kit gives a project

The kit installs a process, not a framework: role cards in `.cursor/agents/`, a shared contract in `.cursor/rules/pipeline.mdc`, two skills (`conductor` and `prd-decompose`), and two zero-dependency scripts in `scripts/kit/`. The process has one entry point, `/conductor`, and two routes:

- **Planning route:** a PRD goes in; task briefs `docs/tasks/<T>/brief.md` come out in a planning PR.
- **Task route:** one task goes in; a Draft PR with a spec, reviewed tests and an implementation comes out, after 8 roles and up to 11 stages.

The human owner decides every owner-level question and is the only one who approves and merges. Agents never merge.

## 2. The flow

```
PRD (docs/...)  ->  /conductor <prd path>      planning route
                      architect (decompose) writes briefs
                      questions? -> owner answers -> architect again (no round limit)
                    planning PR (briefs only)   -> owner reviews and merges
scaffold        ->  plain PR (no conductor)     -> owner reviews and merges
each task       ->  /conductor T-001            task route, 11 stages
                    Draft PR (task.md, tests, code)  -> gate in CI -> owner merges
```

## 3. When to call /conductor, and when to make a plain PR

Decide from what the change is, not from its size alone:

- **Call `/conductor <prd path>`** (or "decompose <path>") when there is an approved PRD to turn into tasks, or when a new PRD section needs planning.
- **Call `/conductor <T>`** for a task that has a brief, and **`/conductor` with a plain description** for a new feature or behaviour change that has no brief. Use it whenever the change needs acceptance criteria, tests and review: a feature, a bug fix with a behaviour change, anything touching security.
- **Make a plain PR without the conductor** for: typo and wording fixes, docs, config values, the first scaffold of a project (before a test command exists), a `kit sync` update, and fixes to briefs of tasks that have not started. Such a PR changes no `task.md`, so the gate does not apply; project CI and owner review do.
- **If you are not sure**, ask the owner. The conductor itself asks when the input does not clearly name a PRD, a task ID or one task.

A plain PR may still be made by a Cloud Agent or a chat bot; it just does not run the pipeline. A brief may mark such a task with `Route: direct`.

## 4. Installing and first steps

1. `node <kit>/bin/kit.mjs init <project-dir>` (`init` is an alias of `sync`). It copies the 14 managed files, writes `.kit/lock.json`, adds `.kit/logs/` to `.gitignore`, and creates a starter `AGENTS.md` if none exists.
2. Fill in `AGENTS.md`: the overview and `## Commands` (`test`, `lint`, `typecheck`, `build`; write `none` for a command the project does not have yet). `tracker.mjs open` refuses to start while a placeholder is left.
3. Commit the kit in its own PR. Add the reference workflow from the README to `.github/workflows/` and make its `kit` check required in a branch ruleset.
4. Run `node scripts/kit/tracker.mjs check`; it must print `CHECK: OK`.

## 5. Planning: from PRD to briefs

Run `/conductor docs/<prd>.md`. The conductor creates a `plan/<slug>` branch and launches the architect in `decompose` mode, which follows `.cursor/skills/prd-decompose/SKILL.md`:

- one brief per task, each a vertical slice that one pipeline run can deliver;
- IDs `T-001`, `T-002` and so on, continuing after the highest existing `T-<n>`, never reused, even for cancelled tasks;
- each brief names its PRD sections, dependencies, order, `Security: required` or `skip` with a reason, acceptance criteria, verification and route;
- items left out on purpose go to a parking lot, which the conductor puts into the planning PR description.

The architect writes only briefs: no `task.md`, no code. When it needs an owner decision, it stops and asks (section 7). When no question is open, the conductor checks the result (only brief files changed, IDs contiguous, sections and Security present, dependencies valid), makes one commit `docs: decompose <prd> into <N> task briefs` with no `Role:` trailer, pushes, and opens the planning PR. You review it and merge it.

A later re-plan is another planning PR. It may add briefs or change briefs of tasks that have not started, never a brief whose `task.md` exists.

## 6. Running a task

Run `/conductor T-001` (or `/conductor` with a description for a task without a brief).

1. The conductor creates `task/<T>-<slug>` and opens the task in the tracker. With a brief, the `Security` value comes from the brief. Without a brief, the conductor asks you whether security review is `required` or `skip`, and stops if you do not answer.
2. Stage 1: the architect creates `docs/tasks/<T>/task.md` from the brief (or your words), adds interfaces and stubs, and keeps the brief's goal, criteria and Security unless something forces a change, which it records with a reason. The brief itself stays unchanged.
3. The tester writes failing tests; `ci-runner` confirms they fail for the right reason; the test reviewer approves them and the tests are locked at that commit (`LOCK_SHA`).
4. The developer makes the locked tests pass; `ci-runner`, the code reviewer, the auditor and (when Security is `required`) the security reviewer check the result; a final CI run follows.
5. The conductor runs the local gate and opens a Draft PR. CI runs the gate again. You review and merge.

Only the conductor commits, one commit per writing stage, each with exactly one `Role: architect|tester|developer` trailer. A task PR touches `docs/tasks/` only inside its own folder and never edits a `brief.md`; brief fixes go in a separate plain PR.

## 7. Questions to the owner

Roles decide routine choices (DL-0) and confident assumptions (DL-1) themselves. Owner decisions (DL-2: user-visible wording or layout, data, money, security or access, public API, departures from the PRD or spec, irreversible changes, and low-confidence assumptions) always come to you. The role replies `STATUS: ESCALATE` with a numbered list. For each question it gives the options, its recommended option, and its confidence in that recommendation (high, medium or low) with a one-line reason. The format is defined once in `pipeline.mdc`:

```
1. Should a repeated key keep the first or the last value?
   Options: A) last value wins; B) first value wins; C) collect into an array
   Recommended: A
   Confidence: medium (common in URL libraries, but the PRD does not say)
```

The conductor relays the list unchanged and waits. It never picks an option for you, even the recommended one. Your answer goes back to the role verbatim in `Owner answers:`. In planning, answers are recorded under `## Owner decisions` in the affected briefs; in a task, under `## Owner clarifications` in `task.md`. There is no limit on question rounds: the run simply waits for you.

## 8. Returns to an earlier stage

The pipeline sends work back instead of letting a role cross its boundary. A BLOCK names the role that owns the fix:

- tests wrong, or failing for the wrong reason: back to the tester, then the red CI run and the test review again;
- implementation wrong (CI, code review, audit or security): back to the developer, then CI and every later check again;
- spec wrong (a BLOCK from the tester, or any BLOCK naming a spec defect): back to the architect, then every later stage again; the test reviewer locks the new HEAD (re-lock), so the lock always covers the final spec and tests;
- the task itself is wrong or needs your decision: the role replies ESCALATE and the conductor asks you.

A stage may loop at most 3 times on BLOCK; after that the conductor stops and asks you. Owner questions have no such limit.

## 9. Driving the kit from a chat bot or a Cloud Agent

The same rules apply; only the channel differs.

- Start the run with the same words a person would use: `/conductor docs/<prd>.md`, `/conductor T-003`, or `/conductor` plus a task description.
- A headless run (`agent -p`, a Cloud Agent without a person attached) cannot ask questions. On ESCALATE, or when Security must be asked, the conductor stops and reports the questions; it commits nothing for the open step. The bot relays the questions to the owner, waits, and starts a new run that carries the owner's answers verbatim. The bot never answers for the owner.
- A run that stopped can resume: the conductor reads `.kit/logs/<T>/log.md` and continues after the last DONE stage.
- The conductor pushes only after `GATE: GO` (task route) or after the planning commit, and opens Draft PRs only. Bots and agents never merge, approve or mark a PR ready.

## 10. The gate in CI

The reference workflow always reports one `kit` check. It always runs `tracker.mjs check` (kit integrity). If the PR changes a `docs/tasks/<T>/task.md`, it also runs `gate --auto --no-evidence`, which checks the trail of that one task; otherwise the gate does not apply. The exact list of gate checks is in [reference.md](reference.md#what-the-gate-checks). The gate is a tripwire for process drift, not a security boundary: trailers can be forged and the workflow file is project-owned. Owner review stays the real control.

## 11. Updating and removing the kit

- **Update:** run `node <kit>/bin/kit.mjs sync <project-dir>` in its own PR, not together with briefs or task work. `sync` refuses to overwrite hand-edited managed files unless you pass `--force`; put project-specific know-how into your own skills and rules instead. Read the CHANGELOG for upgrade notes.
- **Remove:** delete the kit paths listed in the README (role cards, `pipeline.mdc`, the two kit skills, `scripts/kit/`, `.kit/`, and the gate workflow if it only runs kit scripts). Briefs and task specs in `docs/tasks/` are plain markdown, so the project stays readable and workable without the kit.
