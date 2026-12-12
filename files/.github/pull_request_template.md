## Task

- Spec: `docs/tasks/<T>/task.md`
- Task: `<T>` — <short title>
- Security: `required | skip`
- Risk: `low | medium | high`

## Summary

<!-- What changed and why, in a few sentences. -->

## Verification

- LOCK_SHA (reviewed test commit): `<sha>`
- `node scripts/kit/tracker.mjs gate <T>`: `GATE: GO`
- `kit check`: OK
- CI: <red / full / security / final results from exit-codes.txt>

## Human review checklist

- [ ] Diff inspected
- [ ] Tests not altered after LOCK_SHA
- [ ] Ready to approve and merge by the human owner
