# cursor-dev-kit reference

Exact facts about the kit. For how to work with it, read [guide.md](guide.md).

## Routes of /conductor

| Input | Route |
| --- | --- |
| A path to a PRD file that exists, or "decompose <path>" | Planning: `plan/<slug>` branch, briefs only, one commit without a `Role:` trailer, planning PR |
| A task ID `<T>` with `docs/tasks/<T>/brief.md` on the default branch | Task route from the brief |
| Free text describing one task | Task route from the owner's words; the conductor assigns the next ID |
| None of these, or more than one | The conductor asks the owner |

Task IDs: `T-` plus at least three digits (`T-001`), the next number after the highest `T-<n>` folder under `docs/tasks/`, never reused. Other folder names are ignored.

## Files in docs/tasks/<T>/

| File | Written by | When | Notes |
| --- | --- | --- | --- |
| `brief.md` | architect, `decompose` mode | planning PR | Planning input. Read-only in task PRs. Holds `Security: required` or `skip` and `## Owner decisions`. |
| `task.md` | architect, `refine` mode | stage 1 of the task | Task spec: goal, acceptance criteria, Security, non-goals, key interfaces, `## Owner clarifications`. The conductor never writes it. |

Both are plain markdown with no frontmatter or kit markers.

## Roles

| Role | Kind | Responsibility |
| --- | --- | --- |
| `architect` | writes | `refine` (default): creates and refines `task.md`, adds interfaces or stubs. `decompose`: writes briefs only, following `.cursor/skills/prd-decompose/SKILL.md`. |
| `tester` | writes | Failing tests from the acceptance criteria, in test files only. |
| `developer` | writes | Production code that passes the locked tests. Never edits tests, `docs/tasks/` or protected process files. |
| `ci-runner` | runs | Runs the `AGENTS.md` commands in modes `red`, `full`, `security`, `final`; writes only `.kit/logs/<T>/<mode>/`. |
| `test-reviewer` | `readonly: true` | Reviews the tests; on DONE gives `LOCK_SHA`. |
| `code-reviewer` | `readonly: true` | Reviews the code and the diff since `LOCK_SHA`; on DONE gives `RISK`. |
| `auditor` | `readonly: true` | Audits commit history, trailers, the lock and evidence. |
| `security` | `readonly: true` | Security review when `Security: required`. |

## Stages of the task route

| # | Stage | Role | Recorded as |
| --- | --- | --- | --- |
| 1 | architect | `architect` (`refine`), commit `Role: architect` | `architect` |
| 2 | tester | `tester`, commit `Role: tester` | `tester` |
| 3 | ci-red | `ci-runner` mode `red`: test fails, other commands 0 or skipped | `ci-red` |
| 4 | test-reviewer | `test-reviewer`, then `tracker.mjs lock <T> <LOCK_SHA>` | `test-reviewer` |
| 5 | developer | `developer`, commit `Role: developer` | `developer` |
| 6 | ci-full | `ci-runner` mode `full` | `ci-full` |
| 7 | code-reviewer | `code-reviewer` | `code-reviewer` |
| 8 | auditor | `auditor` | `auditor` |
| 9 | ci-security | `ci-runner` mode `security` (only if `Security: required`) | `ci-security` |
| 10 | security | `security` (only if `Security: required`) | `security` |
| 11 | ci-final | `ci-runner` mode `final` | `ci-final` |

## Reply statuses and returns

Every role ends with `STATUS: DONE | BLOCK | ESCALATE`.

| Result | Goes to |
| --- | --- |
| BLOCK from `ci-runner` (red) or `test-reviewer` | `tester`, then ci-red and test-reviewer again |
| BLOCK from ci-full/ci-final, `code-reviewer`, `auditor` or `security` | `developer`, then ci-full and every later check |
| BLOCK from `tester`, or any BLOCK naming a spec defect | `architect`, then every later stage; `test-reviewer` re-locks the new HEAD |
| ESCALATE from any role | The owner; the conductor waits for the actual answer and passes it verbatim in `Owner answers:` |
| Missing or malformed STATUS | One relaunch, then the owner |

At most 3 BLOCK loops per stage, then the owner. Owner questions have no round limit.

## Decision levels

| Level | Covers | Who decides |
| --- | --- | --- |
| DL-0 | Routine choices that change neither behaviour nor the spec | The role, noted briefly |
| DL-1 | Assumptions with confidence `high` or `medium` | The role, stated with its confidence; `low` becomes DL-2 |
| DL-2 | User-visible wording or layout, data or migration, money, security or access, public API, departures from product docs or the spec, irreversible changes | The owner, through `STATUS: ESCALATE` |

ESCALATE question format (defined in `pipeline.mdc`): for each question, the options, the recommended option, and the confidence in it (`high`, `medium` or `low`) with a one-line reason.

## CLI and tracker commands

```
node <kit>/bin/kit.mjs init  [dir] [--force]   # first install; alias of sync
node <kit>/bin/kit.mjs sync  [dir] [--force]   # install or update the managed files and .kit/lock.json
node <kit>/bin/kit.mjs check [dir]             # read-only drift check against this kit version
node scripts/kit/tracker.mjs check             # kit integrity inside the project, no kit checkout
node scripts/kit/tracker.mjs open <T> [--security <required|skip>]
node scripts/kit/tracker.mjs record <T> <stage> [--file <path>]
node scripts/kit/tracker.mjs lock <T> <sha>
node scripts/kit/tracker.mjs gate <T|--auto> [--no-evidence]
```

`open` reads `Security` from `docs/tasks/<T>/brief.md` when it exists; it fails on a missing value, the literal `required | skip`, or a conflicting `--security`. Without a brief it requires `--security` with the owner's answer.

## kit check versus project CI

`kit check` and `tracker.mjs check` verify kit integrity only: every managed file matches its SHA-256 in `.kit/lock.json`, no project card shadows a kit role, and `.cursorignore` does not hide `.kit/logs/` (`kit check` also compares the lock with the kit version). The project's tests, lint and build are the project's own CI job, run by `ci-runner` in the pipeline and by the project's workflow in CI; they are not part of the kit.

## What the gate checks

`gate` prints one `PASS` or `FAIL` line per check, then `GATE: GO` (exit 0) or `GATE: NO-GO` (exit 1). In CI the reference workflow runs `gate --auto --no-evidence` only when the PR changes a `docs/tasks/<T>/task.md`; `--auto` fails unless exactly one task's `task.md` changed.

Checks in both modes (local and `--no-evidence`):

- `task.md declares Security: required|skip`
- `working tree is clean`
- `commits for architect, tester, developer exist`
- `commit order is architect, tester, developer`
- `no architect or tester commit after the last developer commit`
- `every task commit has exactly one Role trailer: architect, tester or developer`
- `no commit made under the conductor trailer`
- `.kit/lock.json exists and is valid JSON`
- `docs/tasks/ changed only by architect commits`
- `no protected process file changed in the task` (`AGENTS.md`, `.cursor/`, `.kit/`, `scripts/kit/` and every managed file in `.kit/lock.json`; `.github/workflows/` stays project-owned)
- `the PR changes docs/tasks/ only inside docs/tasks/<T>/`
- `no brief.md changed (briefs are read-only in a task PR; fix them in a separate docs-only PR)`
- `files changed by tester are unchanged after the test lock` (locally the lock is the recorded lock event; in CI it is the last `Role: tester` commit)

Local checks only (they need the gitignored `.kit/logs/<T>/`):

- `events.jsonl has an open event matching task.md`
- `stage <stage> latest STATUS is DONE` for every required stage
- `report reports/<stage>.md exists`
- `lock event holds a commit that is an ancestor of HEAD`
- `<mode>/exit-codes.txt` rules: in `red` the test is non-zero and others 0 or skipped; in `full`, `security` and `final` every entry is 0 or skipped with at least one 0

The planning commit and other plain PRs change no `task.md`, so the gate does not run for them.
