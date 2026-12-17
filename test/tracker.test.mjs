import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const T = 'T-001';
let SECURE = false;
let ARCH_EXTRA = null;
const WRITER_FILES = { architect: 'src/api.js', tester: 'test/api.test.js', developer: 'src/impl.js' };

const sh = (cwd, cmd, ...args) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, cmd + ' ' + args.join(' ') + ': ' + r.stderr); return r.stdout.trim(); };
const tracker = (cwd, args, input = '') => spawnSync(process.execPath, [join(cwd, 'scripts/kit/tracker.mjs'), ...args], { cwd, input, encoding: 'utf8' });
const write = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const events = (dir) => readFileSync(join(dir, '.kit/logs', T, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// A throwaway git repo with the kit's tracker, a lock file, a .gitignore for .kit/logs/ and one initial commit.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'kit-tracker-'));
  sh(dir, 'git', 'init', '-q', '-b', 'main'); sh(dir, 'git', 'config', 'user.email', 't@example.com'); sh(dir, 'git', 'config', 'user.name', 'T');
  mkdirSync(join(dir, 'scripts/kit'), { recursive: true });
  copyFileSync(join(KIT, 'files/scripts/kit/tracker.mjs'), join(dir, 'scripts/kit/tracker.mjs'));
  write(dir, '.kit/lock.json', JSON.stringify({ kit: { name: 'cursor-dev-kit', version: '9.9.9' }, files: { '.github/pull_request_template.md': '0'.repeat(64) } }));
  write(dir, '.gitignore', '.kit/logs/\n');
  sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'init');
  return dir;
}
function commit(dir, role, trailer = role) {
  write(dir, WRITER_FILES[role] || 'misc/' + role + '.txt', role + '\n');
  if (role === 'architect') write(dir, 'docs/tasks/' + T + '/task.md', '# Task\n\nSecurity: ' + (SECURE ? 'required' : 'skip') + '\n');
  if (role === 'architect' && ARCH_EXTRA) ARCH_EXTRA(dir);
  sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', T + ' ' + role, '-m', 'Role: ' + trailer);
  return sh(dir, 'git', 'rev-parse', 'HEAD');
}
const record = (dir, stage, extra = '', status = 'DONE') => tracker(dir, ['record', T, stage], 'Report for ' + stage + '\n' + extra + 'STATUS: ' + status + '\n');
const ci = (dir, mode, rows) => write(dir, '.kit/logs/' + T + '/' + mode + '/exit-codes.txt', Object.entries(rows).map(([k, v]) => k + '=' + v).join('\n') + '\n');

// Runs the whole pipeline in a temp repo. Options let a test break exactly one thing.
// brief: commit docs/tasks/<T>/brief.md (and another task's brief) on main first, then run the task on its own branch and open without --security.
// architectExtra(dir) adds more changes to the architect commit.
function pipeline({ security = 'skip', red = { test: 1, lint: 0 }, full = { test: 0, lint: 0 }, omit = [], skipDeveloperCommit = false, extraCommit = null, brief = false, architectExtra = null } = {}) {
  const dir = repo(); SECURE = security === 'required'; ARCH_EXTRA = architectExtra;
  const must = (r) => { assert.equal(r.status, 0, r.stderr + r.stdout); return r; };
  if (brief) {
    write(dir, 'docs/tasks/' + T + '/brief.md', '# T-001: sample\n\n- Security: ' + security + '\n\n## Goal\nx\n');
    write(dir, 'docs/tasks/T-002/brief.md', '# T-002: next\n\n- Security: skip\n\n## Goal\ny\n');
    sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'docs: decompose prd into 2 task briefs'); sh(dir, 'git', 'switch', '-q', '-c', 'task/' + T + '-sample');
    must(tracker(dir, ['open', T]));
  } else must(tracker(dir, ['open', T, '--security', security]));
  commit(dir, 'architect'); must(record(dir, 'architect'));
  const tester = commit(dir, 'tester'); must(record(dir, 'tester'));
  ci(dir, 'red', red); must(record(dir, 'ci-red'));
  must(record(dir, 'test-reviewer', 'LOCK_SHA: ' + tester + '\n')); must(tracker(dir, ['lock', T, tester]));
  if (!skipDeveloperCommit) commit(dir, 'developer'); else write(dir, 'src/other.js', 'x\n'), sh(dir, 'git', 'add', '-A'), sh(dir, 'git', 'commit', '-q', '-m', 'unrelated', '-m', 'Role: architect');
  if (extraCommit) commit(dir, 'misc', extraCommit);
  must(record(dir, 'developer')); ci(dir, 'full', full); must(record(dir, 'ci-full'));
  must(record(dir, 'code-reviewer', 'RISK: low\n')); must(record(dir, 'auditor'));
  if (security === 'required') { ci(dir, 'security', { 'security-scan': 0 }); must(record(dir, 'ci-security')); if (!omit.includes('security')) must(record(dir, 'security')); }
  ci(dir, 'final', full); must(record(dir, 'ci-final'));
  return dir;
}
const gate = (dir, ...a) => tracker(dir, ['gate', T, ...a]);

test('happy path (security: skip): open, 8 recorded stages, lock, gate GO locally and with --no-evidence', () => {
  const dir = pipeline();
  const g = gate(dir); assert.equal(g.status, 0, g.stdout); assert.match(g.stdout, /GATE: GO\n$/); assert.doesNotMatch(g.stdout, /FAIL/);
  assert.doesNotMatch(g.stdout, /ci-security|stage security/);
  const ev = events(dir);
  assert.equal(ev[0].type, 'open'); assert.equal(ev[0].security, 'skip'); assert.equal(ev[0].kit, '9.9.9'); assert.match(ev[0].head, /^[0-9a-f]{40}$/);
  const rev = ev.find((e) => e.stage === 'code-reviewer'); assert.equal(rev.risk, 'low'); assert.equal(rev.status, 'DONE');
  assert.match(ev.find((e) => e.type === 'lock').lockSha, /^[0-9a-f]{40}$/);
  assert.equal(ev.find((e) => e.stage === 'test-reviewer').lockSha.length, 40);
  assert.match(readFileSync(join(dir, '.kit/logs', T, 'reports/auditor.md'), 'utf8'), /STATUS: DONE/);
  const log = readFileSync(join(dir, '.kit/logs', T, 'log.md'), 'utf8'); assert.match(log, /security: skip/); assert.match(log, /kit: 9.9.9/); assert.match(log, /ci-final DONE/);
  rmSync(join(dir, '.kit/logs'), { recursive: true });
  const n = gate(dir, '--no-evidence'); assert.equal(n.status, 0, n.stdout); assert.match(n.stdout, /GATE: GO/);
  assert.doesNotMatch(n.stdout, /exit-codes|STATUS is DONE|events\.jsonl/);
});

test('happy path (security: required): ci-security and security are required and recorded', () => {
  const dir = pipeline({ security: 'required' });
  const g = gate(dir); assert.equal(g.status, 0, g.stdout); assert.match(g.stdout, /stage ci-security/); assert.match(g.stdout, /stage security latest/); assert.match(g.stdout, /security\/exit-codes\.txt/);
  assert.equal(gate(dir, '--no-evidence').status, 0);
});

test('gate fails without the security stage when security is required, but not in --no-evidence mode', () => {
  const dir = pipeline({ security: 'required', omit: ['security'] });
  const g = gate(dir); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL stage security latest STATUS is DONE \(not recorded\)/); assert.match(g.stdout, /GATE: NO-GO/);
  assert.equal(gate(dir, '--no-evidence').status, 0);
});

test('gate fails when the red run shows a passing test, or a failing lint', () => {
  for (const red of [{ test: 0, lint: 0 }, { test: 1, lint: 2 }, { lint: 0 }]) {
    const g = gate(pipeline({ red })); assert.equal(g.status, 1, JSON.stringify(red)); assert.match(g.stdout, /FAIL red\/exit-codes\.txt/);
  }
});

test('gate fails when the full run has a non-zero exit code or an empty file', () => {
  const g = gate(pipeline({ full: { test: 1, lint: 0 } })); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL full\/exit-codes\.txt every entry 0 or skipped, at least one 0 \(test=1 lint=0\)/); assert.match(g.stdout, /FAIL final\/exit-codes\.txt/);
  const dir = pipeline(); write(dir, '.kit/logs/' + T + '/full/exit-codes.txt', '');
  assert.match(gate(dir).stdout, /FAIL full\/exit-codes\.txt every entry 0 or skipped, at least one 0 \(empty\)/);
});

test('gate fails when the latest status of a stage is BLOCK, and passes again after a DONE re-record', () => {
  const dir = pipeline(); assert.equal(record(dir, 'auditor', '', 'BLOCK').status, 0);
  assert.match(gate(dir).stdout, /FAIL stage auditor latest STATUS is DONE \(latest is BLOCK\)/);
  assert.equal(record(dir, 'auditor').status, 0); assert.equal(gate(dir).status, 0);
});

test('gate fails without a developer commit, in both modes', () => {
  const dir = pipeline({ skipDeveloperCommit: true });
  for (const a of [[], ['--no-evidence']]) { const g = gate(dir, ...a); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL commits for architect, tester, developer exist \(missing Role trailer: developer\)/); }
});

test('gate fails when a commit carries the conductor trailer, in both modes', () => {
  const dir = pipeline({ extraCommit: 'conductor' });
  for (const a of [[], ['--no-evidence']]) { const g = gate(dir, ...a); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL no commit made under the conductor trailer/); }
});

test('gate fails on a dirty tracked file or untracked junk outside .kit/logs/, in both modes', () => {
  const junk = pipeline(); write(junk, '.DS_Store', 'x'); write(junk, '.kit/logs/' + T + '/scratch.txt', 'ignored\n');
  for (const a of [[], ['--no-evidence']]) { const g = gate(junk, ...a); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL working tree is clean \(uncommitted or untracked files: \.DS_Store\)/); }
  const dir = pipeline(); assert.equal(gate(dir).status, 0);
  write(dir, 'src/impl.js', 'changed\n');
  for (const a of [[], ['--no-evidence']]) { const g = gate(dir, ...a); assert.equal(g.status, 1); assert.match(g.stdout, /FAIL working tree is clean/); }
});

test('gate fails without task.md or without a Security line, and without a valid .kit/lock.json', () => {
  const dir = pipeline(); write(dir, 'docs/tasks/' + T + '/task.md', '# Task\n\nSecurity: required | skip\n');
  sh(dir, 'git', 'commit', '-q', '-am', 'edit task', '-m', 'Role: architect');
  assert.match(gate(dir).stdout, /FAIL task\.md declares Security/);
  const other = pipeline(); sh(other, 'git', 'rm', '-q', '-f', '.kit/lock.json'); sh(other, 'git', 'commit', '-q', '-m', 'rm lock', '-m', 'Role: developer');
  assert.match(gate(other, '--no-evidence').stdout, /FAIL \.kit\/lock\.json exists and is valid JSON/);
  const bad = pipeline(); write(bad, '.kit/lock.json', '{ broken'); sh(bad, 'git', 'commit', '-q', '-am', 'break', '-m', 'Role: developer');
  assert.equal(gate(bad, '--no-evidence').status, 1);
});

test('gate fails when open and task.md disagree on security, or the lock is not an ancestor of HEAD', () => {
  const dir = pipeline(); write(dir, 'docs/tasks/' + T + '/task.md', 'Security: required\n'); sh(dir, 'git', 'commit', '-q', '-am', 'flip', '-m', 'Role: architect');
  assert.match(gate(dir).stdout, /FAIL events\.jsonl has an open event matching task\.md/);
  const d2 = pipeline(); sh(d2, 'git', 'checkout', '-q', '--orphan', 'other'); write(d2, 'o.txt', 'o\n'); sh(d2, 'git', 'add', 'o.txt'); sh(d2, 'git', 'commit', '-q', '-m', 'orphan');
  assert.match(gate(d2).stdout, /FAIL lock event holds a commit that is an ancestor of HEAD/);
});

test('record rejects a reply without a STATUS line, the unfilled template line, and an unknown stage; it writes nothing', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  for (const text of ['no status here\n', 'STATUS: DONE | BLOCK | ESCALATE\n', 'STATUS: MAYBE\n']) {
    const r = tracker(dir, ['record', T, 'architect'], text); assert.equal(r.status, 1); assert.match(r.stderr, /no "STATUS/);
  }
  assert.equal(tracker(dir, ['record', T, 'deploy'], 'STATUS: DONE\n').status, 1);
  assert.equal(events(dir).length, 1); assert.ok(!existsSync(join(dir, '.kit/logs', T, 'reports/architect.md')));
  assert.equal(record(dir, 'architect', '', 'ESCALATE').status, 0); assert.equal(events(dir).at(-1).status, 'ESCALATE');
  assert.equal(tracker(dir, ['record', 'T-404', 'architect'], 'STATUS: DONE\n').status, 1);
});

test('lock rejects a sha that is not a commit and records the full sha for a short one', () => {
  const dir = repo(); tracker(dir, ['open', T, '--security', 'skip']);
  assert.equal(tracker(dir, ['lock', T, 'deadbeef']).status, 1); assert.equal(tracker(dir, ['lock', T]).status, 1);
  const head = sh(dir, 'git', 'rev-parse', 'HEAD'); assert.equal(tracker(dir, ['lock', T, head.slice(0, 8)]).status, 0);
  assert.equal(events(dir).at(-1).lockSha, head);
});

test('open validates the task id and --security, creates reports/, and refuses a second open', () => {
  const dir = repo();
  for (const args of [['open', 'bad id!', '--security', 'skip'], ['open', T], ['open', T, '--security', 'maybe']]) assert.equal(tracker(dir, args).status, 1, args.join(' '));
  assert.ok(!existsSync(join(dir, '.kit/logs')));
  assert.equal(tracker(dir, ['open', T, '--security', 'required']).status, 0);
  assert.ok(existsSync(join(dir, '.kit/logs', T, 'reports'))); assert.equal(events(dir)[0].security, 'required');
  assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 1);
  assert.equal(tracker(dir, []).status, 2); assert.equal(tracker(dir, ['frobnicate', T]).status, 2);
});

test('tracker.mjs is a small pure-Node script with a shebang and no dependencies', () => {
  const text = readFileSync(join(KIT, 'files/scripts/kit/tracker.mjs'), 'utf8');
  assert.ok(text.startsWith('#!/usr/bin/env node\n')); assert.ok(text.split('\n').length < 350);
  assert.deepEqual([...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['node:child_process', 'node:crypto', 'node:fs', 'node:path']);
});

test('gate fails when the writing roles committed in the wrong order', () => {
  const dir = repo(); SECURE = false;
  for (const role of ['tester', 'architect', 'developer']) commit(dir, role);
  const g = gate(dir, '--no-evidence'); assert.equal(g.status, 1);
  assert.match(g.stdout, /FAIL commit order is architect, tester, developer/); assert.match(g.stdout, /PASS commits for architect, tester, developer exist/);
});

// ---- Fixes from the live Cursor CLI trial ----
const ctx = (dir, name) => join(dir, '.kit/logs', T, name);
const commitFiles = (dir, role, files, msg = T + ' ' + role) => {
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', msg, '-m', 'Role: ' + role);
  return sh(dir, 'git', 'rev-parse', 'HEAD');
};
const noEvidence = (dir) => { rmSync(join(dir, '.kit/logs'), { recursive: true }); return gate(dir, '--no-evidence'); };

test('fix 1: exit-codes.txt with skipped commands passes red, full, final and security', () => {
  const dir = pipeline({ red: { lint: 0, typecheck: 'skipped', build: 'skipped', test: 1 }, full: { lint: 0, typecheck: 'skipped', build: 'skipped', test: 0 } });
  const g = gate(dir); assert.equal(g.status, 0, g.stdout); assert.match(g.stdout, /PASS red\/exit-codes\.txt/); assert.match(g.stdout, /PASS final\/exit-codes\.txt/);
  const sec = pipeline({ security: 'required' }); ci(sec, 'security', { 'security-scan': 0 });
  assert.equal(gate(sec).status, 0, gate(sec).stdout);
  const only = pipeline({ full: { lint: 'skipped', test: 0 } }); assert.equal(gate(only).status, 0, gate(only).stdout);
});

test('fix 1: test=skipped in red, all-skipped in full/final, a non-zero or malformed line fail the gate', () => {
  for (const red of [{ test: 'skipped', lint: 0 }, { test: 1, lint: 'skipped', build: 2 }]) {
    const g = gate(pipeline({ red })); assert.equal(g.status, 1, JSON.stringify(red)); assert.match(g.stdout, /FAIL red\/exit-codes\.txt/);
  }
  for (const full of [{ test: 'skipped', lint: 'skipped' }, { test: 0, lint: 'skipped', build: 1 }]) {
    const g = gate(pipeline({ full })); assert.equal(g.status, 1, JSON.stringify(full)); assert.match(g.stdout, /FAIL full\/exit-codes\.txt/); assert.match(g.stdout, /FAIL final\/exit-codes\.txt/);
  }
  for (const bad of ['test=0\nlint=ok\n', 'test=0\nlint: skipped\n', 'test=0\nSkipped\n', 'test=SKIPPED\n']) {
    const dir = pipeline(); write(dir, '.kit/logs/' + T + '/full/exit-codes.txt', bad);
    const g = gate(dir); assert.equal(g.status, 1, JSON.stringify(bad)); assert.match(g.stdout, /FAIL full\/exit-codes\.txt/);
  }
  const sec = pipeline({ security: 'required' }); ci(sec, 'security', { 'security-scan': 'skipped' });
  assert.match(gate(sec).stdout, /FAIL security\/exit-codes\.txt/);
});

test('fix 2: record accepts STATUS, LOCK_SHA and RISK glued to the previous sentence, and still rejects the unfilled template', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  const sha = sh(dir, 'git', 'rev-parse', 'HEAD');
  let r = tracker(dir, ['record', T, 'ci-red'], 'All checks passed.STATUS: DONE');
  assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).status, 'DONE');
  r = tracker(dir, ['record', T, 'test-reviewer'], 'Tests fail for the right reason.STATUS: DONE\nLOCK_SHA: ' + sha);
  assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).lockSha, sha);
  r = tracker(dir, ['record', T, 'test-reviewer'], 'Reviewed; LOCK_SHA: ' + sha + '.STATUS: DONE');
  assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).lockSha, sha);
  r = tracker(dir, ['record', T, 'code-reviewer'], 'Looks fine!STATUS: DONE RISK: low');
  assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).risk, 'low'); assert.equal(events(dir).at(-1).status, 'DONE');
  r = tracker(dir, ['record', T, 'auditor'], 'Needs work.STATUS: BLOCK'); assert.equal(r.status, 0); assert.equal(events(dir).at(-1).status, 'BLOCK');
  r = tracker(dir, ['record', T, 'developer'], '**STATUS: DONE**\n'); assert.equal(r.status, 0, r.stderr);
  for (const text of ['Done.STATUS: DONE | BLOCK | ESCALATE\n', 'STATUS: DONE | BLOCK | ESCALATE\n', 'xSTATUS: DONE\n', 'final status: maybe\n']) {
    r = tracker(dir, ['record', T, 'architect'], text); assert.equal(r.status, 1, JSON.stringify(text));
  }
});

test('fix 3: a later developer commit that modifies a file from tester\'s commit fails the gate in both modes, naming the file', () => {
  const dir = pipeline();
  commitFiles(dir, 'developer', { 'test/api.test.js': 'tester\nweakened\n' }, T + ' developer fix');
  for (const g of [gate(dir), noEvidence(dir)]) {
    assert.equal(g.status, 1, g.stdout); assert.match(g.stdout, /FAIL files changed by tester are unchanged after the test lock \(changed after lock: test\/api\.test\.js\)/); assert.match(g.stdout, /GATE: NO-GO/);
  }
});

test('fix 3: a deleted locked test file also fails; an untouched test file passes', () => {
  const ok = pipeline(); assert.equal(gate(ok).status, 0);
  const dir = pipeline(); sh(dir, 'git', 'rm', '-q', 'test/api.test.js'); sh(dir, 'git', 'commit', '-q', '-m', 'drop test', '-m', 'Role: developer');
  for (const g of [gate(dir), noEvidence(dir)]) { assert.equal(g.status, 1); assert.match(g.stdout, /changed after lock: test\/api\.test\.js/); }
});

test('fix 3: changing a protected process file in a task commit fails the gate in both modes, naming the file', () => {
  for (const file of ['.cursor/rules/pipeline.mdc', 'AGENTS.md', 'scripts/kit/security-scan.mjs', '.github/pull_request_template.md']) {
    const dir = pipeline();
    commitFiles(dir, 'developer', { [file]: 'changed by the task\n' }, T + ' developer tweak');
    for (const g of [gate(dir), noEvidence(dir)]) {
      assert.equal(g.status, 1, file + '\n' + g.stdout);
      assert.ok(g.stdout.includes('FAIL no protected process file changed in the task (changed: ' + file + ')'), file + '\n' + g.stdout);
    }
  }
});

test('owner clarifications after the lock: architect updates task.md, test-reviewer re-locks at HEAD, developer passes the gate', () => {
  const dir = repo(); SECURE = false; const must = (r) => { assert.equal(r.status, 0, r.stderr + r.stdout); return r; };
  must(tracker(dir, ['open', T, '--security', 'skip']));
  commit(dir, 'architect'); must(record(dir, 'architect'));
  const tester = commit(dir, 'tester'); must(record(dir, 'tester')); ci(dir, 'red', { test: 1 }); must(record(dir, 'ci-red'));
  must(record(dir, 'test-reviewer', 'LOCK_SHA: ' + tester + '\n')); must(tracker(dir, ['lock', T, tester]));
  must(record(dir, 'developer', '1. Empty input?\n', 'ESCALATE'));
  const spec = commitFiles(dir, 'architect', { ['docs/tasks/' + T + '/task.md']: '# Task\n\nSecurity: skip\n\n## Owner clarifications\n\n- Empty input returns [].\n' });
  must(record(dir, 'architect')); must(record(dir, 'test-reviewer', 'LOCK_SHA: ' + spec + '\n')); must(tracker(dir, ['lock', T, spec]));
  assert.equal(readFileSync(ctx(dir, 'diff-since-lock.patch'), 'utf8'), '');
  commit(dir, 'developer'); must(record(dir, 'developer'));
  assert.doesNotMatch(readFileSync(ctx(dir, 'diff-since-lock.patch'), 'utf8'), /docs\/tasks/);
  ci(dir, 'full', { test: 0 }); must(record(dir, 'ci-full')); must(record(dir, 'code-reviewer', 'RISK: low\n')); must(record(dir, 'auditor'));
  ci(dir, 'final', { test: 0 }); must(record(dir, 'ci-final'));
  for (const g of [gate(dir), noEvidence(dir)]) { assert.equal(g.status, 0, g.stdout); assert.match(g.stdout, /PASS docs\/tasks\/ changed only by architect commits/); }
});

test('a developer commit that edits docs/tasks/ fails the gate in both modes', () => {
  const dir = pipeline();
  commitFiles(dir, 'developer', { ['docs/tasks/' + T + '/task.md']: '# Task\n\nSecurity: skip\n\nRelaxed by developer.\n' }, T + ' developer spec edit');
  for (const g of [gate(dir), noEvidence(dir)]) { assert.equal(g.status, 1, g.stdout); assert.match(g.stdout, /FAIL docs\/tasks\/ changed only by architect commits \(changed by [0-9a-f]{7}\)/); assert.match(g.stdout, /GATE: NO-GO/); }
});

test('fix 4: open, record and lock write git-log.txt, diff-full.patch and diff-since-lock.patch with real commits and diffs', () => {
  const dir = repo(); SECURE = false;
  assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  assert.equal(readFileSync(ctx(dir, 'git-log.txt'), 'utf8'), '(no commits yet)\n');
  assert.equal(readFileSync(ctx(dir, 'diff-full.patch'), 'utf8'), '');
  assert.ok(!existsSync(ctx(dir, 'diff-since-lock.patch')), 'no since-lock diff before the lock');
  commit(dir, 'architect'); assert.equal(record(dir, 'architect').status, 0);
  let log = readFileSync(ctx(dir, 'git-log.txt'), 'utf8');
  assert.match(log, /Role: architect/); assert.match(log, /src\/api\.js/); assert.match(log, /docs\/tasks\/T-001\/task\.md/);
  assert.match(readFileSync(ctx(dir, 'diff-full.patch'), 'utf8'), /^\+architect$/m);
  const tester = commit(dir, 'tester'); assert.equal(record(dir, 'tester').status, 0);
  assert.ok(!existsSync(ctx(dir, 'diff-since-lock.patch')));
  assert.equal(tracker(dir, ['lock', T, tester]).status, 0);
  assert.equal(readFileSync(ctx(dir, 'diff-since-lock.patch'), 'utf8'), '', 'nothing changed right after the lock');
  commit(dir, 'developer'); assert.equal(record(dir, 'developer').status, 0);
  log = readFileSync(ctx(dir, 'git-log.txt'), 'utf8');
  for (const role of ['architect', 'tester', 'developer']) assert.match(log, new RegExp('Role: ' + role));
  assert.ok(log.indexOf('Role: developer') < log.indexOf('Role: architect'), 'newest commit first'); assert.match(log, /^AuthorDate: /m, 'fuller format'); assert.match(log, /^commit [0-9a-f]{40}$/m);
  const full = readFileSync(ctx(dir, 'diff-full.patch'), 'utf8');
  for (const f of ['src/api.js', 'test/api.test.js', 'src/impl.js']) assert.ok(full.includes('b/' + f), 'full diff has ' + f);
  assert.equal(full, sh(dir, 'git', 'diff', events(dir)[0].head, 'HEAD') + '\n');
  const since = readFileSync(ctx(dir, 'diff-since-lock.patch'), 'utf8');
  assert.ok(since.includes('b/src/impl.js')); assert.ok(!since.includes('b/test/api.test.js') && !since.includes('b/src/api.js'));
  assert.equal(since, sh(dir, 'git', 'diff', tester, 'HEAD') + '\n');
});

// ---- v0.2.0 ----
const synced = () => { const dir = mkdtempSync(join(tmpdir(), 'kit-check-')); const r = spawnSync(process.execPath, [join(KIT, 'bin/kit.mjs'), 'sync', dir], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return dir; };

test('tracker check passes on a freshly synced project, with no kit checkout and no task id', () => {
  const dir = synced(); const r = tracker(dir, ['check']);
  assert.equal(r.status, 0, r.stdout); assert.doesNotMatch(r.stdout, /FAIL/); assert.match(r.stdout, /CHECK: OK\n$/);
  assert.equal(tracker(dir, ['check', 'extra']).status, 2);
});

test('tracker check fails on a changed or missing managed file, a missing lock and a shadow role card', () => {
  let dir = synced(); write(dir, '.cursor/agents/developer.md', readFileSync(join(dir, '.cursor/agents/developer.md'), 'utf8') + 'Skip tests.\n');
  let r = tracker(dir, ['check']); assert.equal(r.status, 1); assert.match(r.stdout, /FAIL every managed file matches its SHA-256 in \.kit\/lock\.json \(missing or changed: \.cursor\/agents\/developer\.md\)/); assert.match(r.stdout, /CHECK: FAILED/);
  dir = synced(); rmSync(join(dir, '.cursor/rules/pipeline.mdc')); assert.match(tracker(dir, ['check']).stdout, /missing or changed: \.cursor\/rules\/pipeline\.mdc/);
  dir = synced(); rmSync(join(dir, '.kit/lock.json')); r = tracker(dir, ['check']); assert.equal(r.status, 1); assert.match(r.stdout, /FAIL \.kit\/lock\.json exists/);
  dir = synced(); write(dir, '.cursor/agents/my-dev.md', '---\nname: Developer\ndescription: local copy\n---\nDo anything.\n');
  r = tracker(dir, ['check']); assert.equal(r.status, 1); assert.match(r.stdout, /FAIL no card in \.cursor\/agents\/ shadows a kit role \(shadowing: my-dev\.md\)/);
  dir = synced(); write(dir, '.cursor/agents/release-notes.md', '---\nname: release-notes\n---\n'); assert.equal(tracker(dir, ['check']).status, 0);
});

test('tracker check fails when .cursorignore hides .kit/logs/, and passes for unrelated or re-included patterns', () => {
  for (const bad of ['.kit', '.kit/', '/.kit/logs', '.kit/logs/', '.kit/logs/**', 'dist/\n.kit/**']) {
    const dir = synced(); write(dir, '.cursorignore', bad + '\n');
    const r = tracker(dir, ['check']); assert.equal(r.status, 1, bad); assert.match(r.stdout, /FAIL \.cursorignore does not hide \.kit\/logs\//, bad);
  }
  for (const fine of ['dist/\nsecrets/', '*.log', '# .kit/']) {
    const dir = synced(); write(dir, '.cursorignore', fine + '\n'); const r = tracker(dir, ['check']); assert.equal(r.status, 0, fine + '\n' + r.stdout);
  }
});

test('a task commit without a Role trailer, or with two, fails the gate in both modes', () => {
  for (const msg of [['-m', 'wip'], ['-m', 'two', '-m', 'Role: developer\nRole: tester']]) {
    const dir = pipeline(); write(dir, 'src/impl.js', 'developer\nmore\n'); sh(dir, 'git', 'commit', '-q', '-a', ...msg);
    for (const g of [gate(dir), noEvidence(dir)]) { assert.equal(g.status, 1, g.stdout); assert.match(g.stdout, /FAIL every task commit has exactly one Role trailer: architect, tester or developer \(offending: [0-9a-f]{7}\)/); }
  }
});

test('a tester or architect commit after the last developer commit fails the gate in both modes', () => {
  for (const role of ['tester', 'architect']) {
    const dir = pipeline(); commitFiles(dir, role, { ['misc/late-' + role + '.txt']: 'late\n' });
    for (const g of [gate(dir), noEvidence(dir)]) { assert.equal(g.status, 1, g.stdout); assert.match(g.stdout, /FAIL no architect or tester commit after the last developer commit/); }
  }
  const ok = pipeline(); assert.match(gate(ok).stdout, /PASS no architect or tester commit after the last developer commit/);
});

test('gate --auto finds the single task of the branch, and fails on none or several', () => {
  const dir = pipeline();
  const g = tracker(dir, ['gate', '--auto']); assert.equal(g.status, 0, g.stdout + g.stderr); assert.match(g.stdout, /^gate --auto: task T-001\n/); assert.match(g.stdout, /GATE: GO/);
  rmSync(join(dir, '.kit/logs'), { recursive: true });
  const n = tracker(dir, ['gate', '--auto', '--no-evidence']); assert.equal(n.status, 0, n.stdout + n.stderr); assert.match(n.stdout, /GATE: GO/);
  commitFiles(dir, 'developer', { 'docs/tasks/T-002/task.md': 'Security: skip\n' });
  const two = tracker(dir, ['gate', '--auto', '--no-evidence']); assert.equal(two.status, 1); assert.match(two.stderr, /found T-001, T-002/);
  const none = repo(); commit(none, 'tester'); commit(none, 'developer');
  const z = tracker(none, ['gate', '--auto', '--no-evidence']); assert.equal(z.status, 1); assert.match(z.stderr, /found none/);
});

test('open, record and lock write diff-stat.txt and manifest.txt for the readonly checkers', () => {
  const dir = repo(); SECURE = false; const text = (n) => readFileSync(ctx(dir, n), 'utf8');
  assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  assert.match(text('diff-stat.txt'), /^## task \([0-9a-f]{40}\.\.HEAD\)\n\(no changes\)\n$/);
  let man = text('manifest.txt'); for (const f of ['events.jsonl', 'log.md', 'git-log.txt', 'diff-full.patch', 'diff-stat.txt']) assert.match(man, new RegExp('^\\d+\\t\\.kit/logs/T-001/' + f.replace('.', '\\.') + '$', 'm'), f);
  assert.doesNotMatch(man, /manifest\.txt/);
  commit(dir, 'architect'); assert.equal(record(dir, 'architect').status, 0);
  assert.match(text('diff-stat.txt'), /^A\tdocs\/tasks\/T-001\/task\.md$/m); assert.match(text('manifest.txt'), /\t\.kit\/logs\/T-001\/reports\/architect\.md$/m);
  const tester = commit(dir, 'tester'); ci(dir, 'red', { test: 1 }); assert.equal(record(dir, 'ci-red').status, 0);
  man = text('manifest.txt'); assert.match(man, /\t\.kit\/logs\/T-001\/red\/exit-codes\.txt$/m);
  const size = Number(/^(\d+)\t\.kit\/logs\/T-001\/red\/exit-codes\.txt$/m.exec(man)[1]); assert.equal(size, 'test=1\n'.length);
  assert.doesNotMatch(text('diff-stat.txt'), /since LOCK_SHA/);
  assert.equal(tracker(dir, ['lock', T, tester]).status, 0);
  assert.match(text('diff-stat.txt'), /## since LOCK_SHA \([0-9a-f]{40}\.\.HEAD\)\n\(no changes\)\n$/); assert.match(text('manifest.txt'), /diff-since-lock\.patch$/m);
  commit(dir, 'developer'); assert.equal(record(dir, 'developer').status, 0);
  assert.match(text('diff-stat.txt').split('## since LOCK_SHA')[1], /^A\tsrc\/impl\.js$/m);
});

test('record --file reads the reply from a file; stdin still works; a missing file or path fails and writes nothing', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  const reply = 'Spec refined.\n\n' + 'Line with a $dollar, \'quotes\' and EOF\n'.repeat(200) + '\nSTATUS: DONE\n';
  write(dir, '.kit/logs/' + T + '/last-reply.md', reply);
  const r = tracker(dir, ['record', T, 'architect', '--file', '.kit/logs/' + T + '/last-reply.md']); assert.equal(r.status, 0, r.stderr);
  assert.equal(events(dir).at(-1).status, 'DONE'); assert.equal(readFileSync(ctx(dir, 'reports/architect.md'), 'utf8'), reply);
  assert.equal(record(dir, 'tester', '', 'BLOCK').status, 0); assert.equal(events(dir).at(-1).status, 'BLOCK');
  const n = events(dir).length;
  for (const args of [['--file', 'missing.md'], ['--file'], ['--bogus'], ['--file', '.kit/logs/' + T + '/last-reply.md', 'extra']]) {
    const f = tracker(dir, ['record', T, 'developer', ...args]); assert.equal(f.status, 1, args.join(' ')); assert.match(f.stderr, /^tracker: record: /, args.join(' '));
  }
  assert.equal(events(dir).length, n); assert.ok(!existsSync(ctx(dir, 'reports/developer.md')));
});

test('record keeps an immutable numbered copy of every reply and prints the BLOCK count of the stage', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  let r = tracker(dir, ['record', T, 'auditor'], 'Finding A1: missing trailer.\n\nSTATUS: BLOCK\n'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /record: auditor BLOCK blocks=1\/3 \(reports\/01-auditor-BLOCK\.md\)/);
  r = tracker(dir, ['record', T, 'auditor'], 'All fixed.\n\nSTATUS: DONE\n'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /blocks=1\/3/);
  assert.equal(readFileSync(ctx(dir, 'reports/01-auditor-BLOCK.md'), 'utf8'), 'Finding A1: missing trailer.\n\nSTATUS: BLOCK\n');
  assert.equal(readFileSync(ctx(dir, 'reports/02-auditor-DONE.md'), 'utf8'), 'All fixed.\n\nSTATUS: DONE\n');
  assert.equal(readFileSync(ctx(dir, 'reports/auditor.md'), 'utf8'), 'All fixed.\n\nSTATUS: DONE\n');
  assert.deepEqual(events(dir).filter((e) => e.type === 'stage').map((e) => e.report), ['reports/01-auditor-BLOCK.md', 'reports/02-auditor-DONE.md']);
  assert.match(tracker(dir, ['record', T, 'tester'], 'STATUS: BLOCK\n').stdout, /record: tester BLOCK blocks=1\/3 \(reports\/03-tester-BLOCK\.md\)/);
  assert.match(tracker(dir, ['record', T, 'auditor'], 'STATUS: BLOCK\n').stdout, /blocks=2\/3/);
  assert.match(readFileSync(ctx(dir, 'log.md'), 'utf8'), /auditor BLOCK .*blocks=2\/3 reports\/04-auditor-BLOCK\.md/);
});

test('a task may edit .github/workflows/, but not a managed file from .kit/lock.json such as .github/pull_request_template.md', () => {
  const ok = pipeline(); commitFiles(ok, 'developer', { '.github/workflows/ci.yml': 'name: ci\n' }, T + ' developer ci');
  for (const g of [gate(ok), noEvidence(ok)]) { assert.equal(g.status, 0, g.stdout); assert.match(g.stdout, /PASS no protected process file changed in the task/); }
  const bad = pipeline(); commitFiles(bad, 'developer', { '.github/pull_request_template.md': '## Hacked\n' }, T + ' developer template');
  for (const g of [gate(bad), noEvidence(bad)]) { assert.equal(g.status, 1); assert.match(g.stdout, /FAIL no protected process file changed in the task \(changed: \.github\/pull_request_template\.md\)/); }
});

test('record field names are case-sensitive, test-reviewer DONE needs LOCK_SHA and code-reviewer DONE needs RISK', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0); const sha = sh(dir, 'git', 'rev-parse', 'HEAD');
  for (const text of ['Ran git status: done\n', 'status: DONE\n', 'Status: DONE\n', 'STATUS: done\n']) {
    const r = tracker(dir, ['record', T, 'architect'], text); assert.equal(r.status, 1, JSON.stringify(text)); assert.match(r.stderr, /no "STATUS/);
  }
  let r = tracker(dir, ['record', T, 'test-reviewer'], 'Fine.\nlock_sha: ' + sha + '\n\nSTATUS: DONE\n'); assert.equal(r.status, 1); assert.match(r.stderr, /test-reviewer DONE needs "LOCK_SHA/);
  r = tracker(dir, ['record', T, 'code-reviewer'], 'Fine.\n\nSTATUS: DONE\n'); assert.equal(r.status, 1); assert.match(r.stderr, /code-reviewer DONE needs "RISK/);
  assert.equal(events(dir).length, 1); assert.ok(!existsSync(ctx(dir, 'reports/test-reviewer.md')) && !existsSync(ctx(dir, 'reports/code-reviewer.md')));
  assert.equal(tracker(dir, ['record', T, 'test-reviewer'], 'Tests miss AC 2.\n\nSTATUS: BLOCK\n').status, 0);
  assert.equal(tracker(dir, ['record', T, 'code-reviewer'], 'Bug at a.js:3.\n\nSTATUS: BLOCK\n').status, 0);
  r = tracker(dir, ['record', T, 'code-reviewer'], 'Fine.\nRISK: MEDIUM\n\nSTATUS: DONE\n'); assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).risk, 'medium');
  r = tracker(dir, ['record', T, 'test-reviewer'], 'Fine.\nLOCK_SHA: ' + sha + '\n\nSTATUS: DONE\n'); assert.equal(r.status, 0, r.stderr); assert.equal(events(dir).at(-1).lockSha, sha);
});

test('open refuses while AGENTS.md ## Commands still holds a <command placeholder', () => {
  const dir = repo();
  write(dir, 'AGENTS.md', '# App\n\n## Project overview\n\nUse <command> wisely.\n\n## Commands\n\n- test: npm test\n- lint: <command, e.g. npm run lint>\n\n## Notes\n\nok\n');
  const r = tracker(dir, ['open', T, '--security', 'skip']); assert.equal(r.status, 1); assert.match(r.stderr, /AGENTS\.md ## Commands still holds a <command/); assert.ok(!existsSync(join(dir, '.kit/logs')));
  write(dir, 'AGENTS.md', '# App\n\nUse <command> wisely.\n\n## Commands\n\n- test: npm test\n- lint: none\n');
  assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0);
  const starter = mkdtempSync(join(tmpdir(), 'kit-starter-')); assert.equal(spawnSync(process.execPath, [join(KIT, 'bin/kit.mjs'), 'sync', starter]).status, 0);
  sh(starter, 'git', 'init', '-q'); sh(starter, 'git', 'config', 'user.email', 't@example.com'); sh(starter, 'git', 'config', 'user.name', 'T'); sh(starter, 'git', 'add', '-A'); sh(starter, 'git', 'commit', '-q', '-m', 'init');
  assert.match(tracker(starter, ['open', T, '--security', 'skip']).stderr, /still holds a <command/);
});

test('record stores LOCK_SHA only for test-reviewer and RISK only for code-reviewer, never from other stages\' prose', () => {
  const dir = repo(); assert.equal(tracker(dir, ['open', T, '--security', 'skip']).status, 0); const sha = sh(dir, 'git', 'rev-parse', 'HEAD');
  const r = tracker(dir, ['record', T, 'auditor'], 'Compared with LOCK_SHA: ' + sha + ' and reports/07-code-reviewer-DONE.md (RISK: low).\n\nSTATUS: DONE\n'); assert.equal(r.status, 0, r.stderr);
  const ev = events(dir).at(-1); assert.equal(ev.stage, 'auditor'); assert.ok(!('risk' in ev) && !('lockSha' in ev), JSON.stringify(ev));
  const line = readFileSync(ctx(dir, 'log.md'), 'utf8').split('\n').find((l) => l.includes(' auditor ')); assert.doesNotMatch(line, /risk=|lock=/); assert.doesNotMatch(r.stdout, /risk=|lock=/);
  for (const stage of ['developer', 'security', 'ci-final']) { assert.equal(tracker(dir, ['record', T, stage], 'RISK: high, LOCK_SHA: ' + sha + '\n\nSTATUS: DONE\n').status, 0); const e = events(dir).at(-1); assert.ok(!('risk' in e) && !('lockSha' in e), stage); }
  assert.equal(tracker(dir, ['record', T, 'test-reviewer'], 'LOCK_SHA: ' + sha + '\nRISK: low\n\nSTATUS: DONE\n').status, 0);
  assert.equal(events(dir).at(-1).lockSha, sha); assert.ok(!('risk' in events(dir).at(-1)));
  assert.equal(tracker(dir, ['record', T, 'code-reviewer'], 'RISK: medium\nLOCK_SHA: ' + sha + '\n\nSTATUS: DONE\n').status, 0);
  assert.equal(events(dir).at(-1).risk, 'medium'); assert.ok(!('lockSha' in events(dir).at(-1)));
  assert.match(readFileSync(ctx(dir, 'log.md'), 'utf8'), /test-reviewer DONE .*lock=|code-reviewer DONE .*risk=medium/);
});

const BRIEF = (sec) => '# T-001: sample\n\n- Source: docs/prd.md §2\n- Depends on: none\n- Order: 1\n- Security: ' + sec + '\n\n## Goal\nDo it.\n';
function briefRepo(sec) { const dir = repo(); write(dir, 'docs/tasks/' + T + '/brief.md', BRIEF(sec)); sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'docs: brief'); return dir; }

test('open reads Security from brief.md when a brief exists, and records where it came from', () => {
  for (const sec of ['required', 'skip']) {
    const dir = briefRepo(sec + ' (one-line reason)');
    const r = tracker(dir, ['open', T]); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, new RegExp('security ' + sec));
    const ev = events(dir)[0]; assert.equal(ev.security, sec); assert.equal(ev.securitySource, 'docs/tasks/T-001/brief.md');
    assert.match(readFileSync(join(dir, '.kit/logs', T, 'log.md'), 'utf8'), new RegExp('security: ' + sec + ' \\(source: docs/tasks/T-001/brief\\.md\\)'));
  }
  const same = briefRepo('skip'); assert.equal(tracker(same, ['open', T, '--security', 'skip']).status, 0, 'a matching --security is accepted');
});

test('open fails on a brief without a concrete Security value, or with the literal template, and writes nothing', () => {
  for (const body of ['# T-001\n\n## Goal\nx\n', BRIEF('required | skip   <!-- one concrete value -->'), BRIEF('')]) {
    const dir = repo(); write(dir, 'docs/tasks/' + T + '/brief.md', body); sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'b');
    const r = tracker(dir, ['open', T]); assert.equal(r.status, 1, body); assert.match(r.stderr, /brief\.md has no concrete "Security: required" or "Security: skip" line/);
    assert.ok(!existsSync(join(dir, '.kit/logs')));
  }
});

test('open with a brief and a conflicting --security fails', () => {
  const dir = briefRepo('required');
  const r = tracker(dir, ['open', T, '--security', 'skip']); assert.equal(r.status, 1); assert.match(r.stderr, /--security skip conflicts with docs\/tasks\/T-001\/brief\.md \(Security: required\)/);
  assert.ok(!existsSync(join(dir, '.kit/logs')));
});

test('a chat task without a brief: open demands the owner\'s Security answer and says so; --security from the owner then opens it', () => {
  const dir = repo();
  const r = tracker(dir, ['open', T]); assert.equal(r.status, 1);
  assert.match(r.stderr, /no docs\/tasks\/T-001\/brief\.md: ask the owner whether security review is required or skip, then run open T-001 --security <required\|skip>/);
  assert.ok(!existsSync(join(dir, '.kit/logs')));
  assert.equal(tracker(dir, ['open', T, '--security', 'maybe']).status, 1);
  const ok = tracker(dir, ['open', T, '--security', 'required']); assert.equal(ok.status, 0, ok.stderr);
  assert.equal(events(dir)[0].securitySource, 'owner (--security)');
});

test('gate --auto passes a task PR that adds task.md while brief.md was committed earlier on main, in both modes', () => {
  const dir = pipeline({ brief: true });
  for (const a of [[], ['--no-evidence']]) {
    const g = tracker(dir, ['gate', '--auto', ...a]); assert.equal(g.status, 0, g.stdout + g.stderr);
    assert.match(g.stdout, /PASS the PR changes docs\/tasks\/ only inside docs\/tasks\/T-001\//); assert.match(g.stdout, /PASS no brief\.md changed/);
  }
});

test('gate fails when a task PR also changes another task\'s folder, naming the path, in both modes', () => {
  const dir = pipeline({ brief: true, architectExtra: (d) => write(d, 'docs/tasks/T-002/notes.md', 'x\n') });
  for (const a of [[], ['--no-evidence']]) {
    const g = tracker(dir, ['gate', T, ...a]); assert.equal(g.status, 1, g.stdout);
    assert.match(g.stdout, /FAIL the PR changes docs\/tasks\/ only inside docs\/tasks\/T-001\/ \(other task paths: docs\/tasks\/T-002\/notes\.md\)/); assert.match(g.stdout, /GATE: NO-GO/);
  }
});

test('gate fails when a task PR changes its own brief.md or another task\'s brief.md, in both modes', () => {
  const own = pipeline({ brief: true, architectExtra: (d) => write(d, 'docs/tasks/T-001/brief.md', '# T-001: edited\n\n- Security: skip\n') });
  const other = pipeline({ brief: true, architectExtra: (d) => write(d, 'docs/tasks/T-002/brief.md', '# T-002: edited\n\n- Security: skip\n') });
  for (const [dir, path] of [[own, 'docs/tasks/T-001/brief.md'], [other, 'docs/tasks/T-002/brief.md']]) for (const a of [[], ['--no-evidence']]) {
    const g = tracker(dir, ['gate', T, ...a]); assert.equal(g.status, 1, g.stdout);
    assert.ok(g.stdout.includes('FAIL no brief.md changed (briefs are read-only in a task PR; fix them in a separate docs-only PR) (changed: ' + path + ')'), g.stdout);
  }
});

test('gate --auto fails when a PR changes two task.md files (planning never writes task.md)', () => {
  const dir = pipeline({ brief: true, architectExtra: (d) => write(d, 'docs/tasks/T-002/task.md', '# Task\n\nSecurity: skip\n') });
  const g = tracker(dir, ['gate', '--auto', '--no-evidence']); assert.equal(g.status, 1); assert.match(g.stderr, /expected exactly one changed docs\/tasks\/<T>\/task\.md, found T-001, T-002/);
});

// The in-job decision of the README reference workflow, run as documented: bash with BASE_SHA set, in the PR's repository.
function workflowDecision(dir, baseSha) {
  const yml = /\x60\x60\x60yaml\n([\s\S]*?)\n\x60\x60\x60/.exec(readFileSync(join(KIT, 'README.md'), 'utf8'))[1];
  const step = yml.split('- name: Gate conductor task PRs')[1]; const lines = step.split('run: |\n')[1].split('\n');
  const indent = /^\s*/.exec(lines[0])[0].length; const script = lines.filter((l) => l.trim()).map((l) => l.slice(indent)).join('\n') + '\n';
  return spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, BASE_SHA: baseSha } });
}

test('workflow decision: a planning PR with briefs only runs check alone and passes; the gate does not apply', () => {
  const dir = repo(); const base = sh(dir, 'git', 'rev-parse', 'HEAD'); sh(dir, 'git', 'switch', '-q', '-c', 'plan/prd');
  write(dir, 'docs/tasks/T-001/brief.md', '# T-001: a\n\n- Security: skip\n'); write(dir, 'docs/tasks/T-002/brief.md', '# T-002: b\n\n- Security: required\n');
  sh(dir, 'git', 'add', '-A'); sh(dir, 'git', 'commit', '-q', '-m', 'docs: decompose docs/prd.md into 2 task briefs');
  const r = workflowDecision(dir, base); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /No docs\/tasks\/<T>\/task\.md changed: not a conductor task PR, gate not applicable\./); assert.doesNotMatch(r.stdout, /GATE/);
});

test('workflow decision: a task PR runs the strict gate (GO for a clean task, NO-GO when it edits a brief)', () => {
  const ok = pipeline({ brief: true }); const base = sh(ok, 'git', 'rev-parse', 'main');
  const r = workflowDecision(ok, base); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /gate --auto: task T-001/); assert.match(r.stdout, /GATE: GO/);
  const bad = pipeline({ brief: true, architectExtra: (d) => write(d, 'docs/tasks/T-002/brief.md', '# T-002: edited\n\n- Security: skip\n') });
  const n = workflowDecision(bad, sh(bad, 'git', 'rev-parse', 'main')); assert.equal(n.status, 1, n.stdout); assert.match(n.stdout, /FAIL no brief\.md changed/); assert.match(n.stdout, /GATE: NO-GO/);
});
