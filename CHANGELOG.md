# Changelog

## 0.3.0 - 2026-12-16
- Conductor is the single entry point with two routes: planning (PRD decomposition) and the task pipeline. When the signal is missing or ambiguous, it asks the owner.
- Decomposition writes docs/tasks/<T>/brief.md per task; the architect creates task.md at stage 1. The conductor no longer creates task.md.
- Architect card: modes refine (default) and decompose; decompose procedure in .cursor/skills/prd-decompose/SKILL.md, read by the architect by path.
- tracker open reads Security from brief.md when a brief exists; without a brief it still takes --security from the owner's answer.
- gate: a task PR must concern exactly one task; brief.md is read-only in a task PR. Brief fixes for future tasks go in a separate docs-only PR.
- README: reference workflow decides inside the job whether the gate applies (no path filters); how to remove the kit.
- Decision levels renamed D0/D1/D2 to DL-0/DL-1/DL-2.
- Decomposition question loop: DL-2 questions go to the owner; the planning PR opens only when none is open. No round limit.
- kit init is an alias of kit sync.
- Kit documentation added under docs/ (guide, reference), with a getting-started section in the README; not copied into projects.
- ESCALATE questions carry options, a recommended option, and a confidence level (high/medium/low) with a one-line reason; defined once in pipeline.mdc.
- Task briefs and specs are plain markdown; removing the kit leaves the project workable.

### Upgrade notes (any consumer)
- Run `kit sync` in the consumer project in its own PR, not together with task briefs or other changes.
- Update the project's gate workflow to the new reference workflow in the README.
- `tracker open <T> --security` is still accepted for tasks without a brief; tasks with a brief no longer need it (a conflicting value fails).
- If project docs or scripts mention the old level names D0/D1/D2, rename them to DL-0/DL-1/DL-2. Decision-log IDs that look the same are unrelated and stay.
- If project docs name a single backlog file for decomposition output, point them to docs/tasks/<T>/brief.md instead.
