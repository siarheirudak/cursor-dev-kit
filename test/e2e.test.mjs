import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Deterministic end-to-end runs of the whole pipeline without any LLM: the test plays the conductor and the roles,
// and runs the real kit (bin/kit.mjs sync, tracker.mjs, security-scan.mjs) and a real node --test in a fresh git repo.
const KIT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const T = 'T-001';
const ENV = { ...process.env }; delete ENV.NODE_TEST_CONTEXT; // nested node --test must run as a top-level runner
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';

const exec = (cwd, cmd, args, input) => spawnSync(cmd, args, { cwd, input, env: ENV, encoding: 'utf8' });
const ok = (r, what) => { assert.equal(r.status, 0, what + '\n' + r.stdout + r.stderr); return r.stdout; };
const git = (dir, ...a) => ok(exec(dir, 'git', a), 'git ' + a.join(' ')).trim();
const write = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const read = (dir, rel) => readFileSync(join(dir, rel), 'utf8');
const logs = (rel = '') => '.kit/logs/' + T + (rel && '/' + rel);
const tracker = (dir, ...a) => exec(dir, process.execPath, ['scripts/kit/tracker.mjs', ...a]);

const AGENTS = '# Demo\n\nTiny Node ESM library.\n\n## Commands\n\n- test: node --test\n- lint: none\n- typecheck: none\n- build: none\n';
const TASK = (extra = '') => '# T-001: add\n\n## Goal\n\nadd(a, b) returns the sum of two numbers.\n\n## Acceptance criteria\n\n1. add(2, 3) returns 5.\n\nSecurity: required (exercises the security stages)\n' + extra;
const STUB = "export function add(a, b) {\n  throw new Error('not implemented');\n}\n";
const TEST = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/add.mjs';\n\ntest('add(2, 3) returns 5', () => assert.equal(add(2, 3), 5));\n";
const IMPL = 'export function add(a, b) {\n  return a + b;\n}\n';

// A fresh repo on main with the kit synced and committed, then the task branch; tracker check passes.
function project({ files = {}, ignore = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kit-e2e-'));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.email', 'e2e@example.com'); git(dir, 'config', 'user.name', 'E2E');
  ok(exec(KIT, process.execPath, ['bin/kit.mjs', 'sync', dir]), 'kit sync');
  write(dir, 'AGENTS.md', AGENTS); write(dir, 'package.json', '{ "type": "module", "scripts": { "test": "node --test" } }\n');
  if (ignore) write(dir, '.gitignore', read(dir, '.gitignore') + ignore);
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'init');
  assert.match(ok(tracker(dir, 'check'), 'tracker check'), /CHECK: OK/);
  git(dir, 'switch', '-q', '-c', 'task/' + T + '-add');
  return dir;
}

// The conductor's moves, as the conductor skill describes them.
function conductor(dir) {
  const c = {
    // Writing role DONE: stage only the verified paths, one commit with the Role trailer; a no-op retry adds no commit.
    commit(role, files) {
      const head = git(dir, 'rev-parse', 'HEAD');
      for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
      if (git(dir, 'status', '--porcelain') === '') return head;
      git(dir, 'add', '--', ...Object.keys(files)); git(dir, 'commit', '-q', '-m', T + ' ' + role + ': work', '-m', 'Role: ' + role);
      assert.equal(git(dir, 'status', '--porcelain'), ''); return git(dir, 'rev-parse', 'HEAD');
    },
    // Reply written to last-reply.md and recorded with record --file; returns the tracker's stdout.
    record(stage, body, status = 'DONE') {
      write(dir, logs('last-reply.md'), body + '\n\nSTATUS: ' + status + '\n');
      return ok(tracker(dir, 'record', T, stage, '--file', logs('last-reply.md')), 'record ' + stage);
    },
    // ci-runner: real node --test (lint, typecheck, build are none), or the real security scan.
    ci(mode) {
      mkdirSync(join(dir, logs(mode)), { recursive: true });
      if (mode === 'security') {
        const r = exec(dir, process.execPath, ['scripts/kit/security-scan.mjs']);
        write(dir, logs('security/scan.txt'), r.stdout + r.stderr); write(dir, logs('security/exit-codes.txt'), 'security-scan=' + r.status + '\n');
        return c.record('ci-security', 'Mode security. security-scan=' + r.status + '. Log: ' + logs('security/scan.txt'));
      }
      const r = exec(dir, process.execPath, ['--test']);
      write(dir, logs(mode + '/test.txt'), r.stdout + r.stderr);
      write(dir, logs(mode + '/exit-codes.txt'), 'lint=skipped\ntypecheck=skipped\nbuild=skipped\ntest=' + r.status + '\n');
      assert.ok(mode === 'red' ? r.status !== 0 : r.status === 0, mode + ' run: test=' + r.status + '\n' + r.stdout);
      return c.record('ci-' + mode, 'Mode ' + mode + '. test=' + r.status + '. Log: ' + logs(mode + '/test.txt'));
    },
    lock(sha) { ok(tracker(dir, 'lock', T, sha), 'lock'); },
  };
  return c;
}

// Stages 1-4: open, architect, tester, ci-red, test-reviewer and the lock.
function upToLock(dir, c) {
  ok(tracker(dir, 'open', T, '--security', 'required'), 'open');
  c.commit('architect', { ['docs/tasks/' + T + '/task.md']: TASK(), 'src/add.mjs': STUB }); c.record('architect', 'Spec refined: 1 acceptance criterion, Security: required, stub src/add.mjs.');
  const tester = c.commit('tester', { 'test/add.test.mjs': TEST }); c.record('tester', 'Added test/add.test.mjs.');
  c.ci('red');
  assert.match(read(dir, logs('red/test.txt')), /not implemented/);
  c.record('test-reviewer', 'Checklist: evidence, right reason, coverage OK.\nLOCK_SHA: ' + tester); c.lock(tester);
  return tester;
}
// Stages 6-11 after the developer commit.
function fromCiFull(dir, c, { codeReview = true } = {}) {
  c.ci('full');
  if (codeReview) c.record('code-reviewer', 'No findings.\nRISK: low');
  c.record('auditor', 'Commits, trailers, lock and evidence verified.');
  c.ci('security'); c.record('security', 'No exploitable path.'); c.ci('final');
}
function assertGo(dir) {
  for (const args of [['gate', T], ['gate', '--auto', '--no-evidence']]) {
    const g = tracker(dir, ...args); assert.equal(g.status, 0, args.join(' ') + '\n' + g.stdout + g.stderr);
    assert.doesNotMatch(g.stdout, /FAIL/); assert.match(g.stdout, /GATE: GO\n$/);
  }
  assert.match(ok(tracker(dir, 'check'), 'tracker check'), /CHECK: OK/);
}
const roles = (dir) => git(dir, 'log', '--reverse', '--format=%(trailers:key=Role,valueonly)', 'main..HEAD').split('\n').filter(Boolean);

test('e2e happy path: all 11 stages with a real red-green node --test and Security: required reach GATE: GO', () => {
  const dir = project(); const c = conductor(dir);
  const tester = upToLock(dir, c);
  c.commit('developer', { 'src/add.mjs': IMPL }); c.record('developer', 'Implemented add in src/add.mjs.');
  fromCiFull(dir, c);
  assertGo(dir);
  assert.deepEqual(roles(dir), ['architect', 'tester', 'developer']);
  const ev = read(dir, logs('events.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(ev.filter((e) => e.type === 'stage').map((e) => e.stage), ['architect', 'tester', 'ci-red', 'test-reviewer', 'developer', 'ci-full', 'code-reviewer', 'auditor', 'ci-security', 'security', 'ci-final']);
  assert.equal(ev.find((e) => e.type === 'lock').lockSha, tester);
  const manifest = read(dir, logs('manifest.txt'));
  for (const f of ['red/test.txt', 'red/exit-codes.txt', 'full/test.txt', 'security/scan.txt', 'final/exit-codes.txt', 'reports/01-architect-DONE.md', 'reports/07-code-reviewer-DONE.md', 'reports/10-security-DONE.md', 'diff-stat.txt', 'diff-since-lock.patch'])
    assert.match(manifest, new RegExp('^\\d+\\t' + (logs(f) + '$').replaceAll('.', '\\.'), 'm'), f);
  assert.doesNotMatch(manifest, /\.log$/m);
  const stat = read(dir, logs('diff-stat.txt'));
  assert.match(stat, /^A\tdocs\/tasks\/T-001\/task\.md$/m); assert.match(stat.split('## since LOCK_SHA')[1], /^M\tsrc\/add\.mjs$/m);
  assert.equal(read(dir, logs('security/exit-codes.txt')), 'security-scan=0\n');
});

test('e2e escalation: Owner clarifications by architect, no-op tester retry, re-lock at the new HEAD, GATE: GO', () => {
  const dir = project(); const c = conductor(dir);
  const tester = upToLock(dir, c);
  c.record('developer', '1. Should add() accept numeric strings? Options: a) no, b) yes.', 'ESCALATE');
  const spec = c.commit('architect', { ['docs/tasks/' + T + '/task.md']: TASK('\n## Owner clarifications\n\n- add() accepts numbers only (owner answer 1a).\n') });
  c.record('architect', 'Recorded the owner answer in ## Owner clarifications.');
  assert.equal(c.commit('tester', { 'test/add.test.mjs': TEST }), spec, 'no empty tester commit'); c.record('tester', 'Existing tests already cover the clarification; no changes.');
  c.ci('red');
  c.record('test-reviewer', 'Re-reviewed after the clarification.\nLOCK_SHA: ' + spec); c.lock(spec);
  assert.notEqual(spec, tester); assert.equal(read(dir, logs('diff-since-lock.patch')), '');
  c.commit('developer', { 'src/add.mjs': IMPL }); c.record('developer', 'Implemented add.');
  assert.doesNotMatch(read(dir, logs('diff-since-lock.patch')), /docs\/tasks/);
  fromCiFull(dir, c);
  assertGo(dir);
  assert.deepEqual(roles(dir), ['architect', 'tester', 'architect', 'developer']);
});

test('e2e review loop: code-reviewer BLOCK, developer fix, DONE; numbered reports keep the history for auditor', () => {
  const dir = project(); const c = conductor(dir);
  upToLock(dir, c);
  c.commit('developer', { 'src/add.mjs': 'export function add(a, b) {\n  console.log(a, b);\n  return a + b;\n}\n' }); c.record('developer', 'Implemented add.');
  c.ci('full');
  const finding = 'F1 src/add.mjs:2 debug output console.log left in production code';
  assert.match(c.record('code-reviewer', finding + '. Fix: developer.', 'BLOCK'), /blocks=1\/3 \(reports\/07-code-reviewer-BLOCK\.md\)/);
  c.commit('developer', { 'src/add.mjs': IMPL }); c.record('developer', 'Removed the debug output (F1).');
  c.ci('full');
  assert.match(c.record('code-reviewer', 'F1 fixed.\nRISK: low'), /blocks=1\/3 \(reports\/10-code-reviewer-DONE\.md\)/);
  fromCiFull(dir, c, { codeReview: false });
  const reports = readdirSync(join(dir, logs('reports')));
  assert.ok(reports.includes('07-code-reviewer-BLOCK.md') && reports.includes('10-code-reviewer-DONE.md'), reports.join());
  assert.ok(read(dir, logs('reports/07-code-reviewer-BLOCK.md')).includes(finding));
  assert.match(read(dir, logs('reports/code-reviewer.md')), /F1 fixed/);
  assert.match(read(dir, logs('manifest.txt')), /reports\/07-code-reviewer-BLOCK\.md$/m);
  assertGo(dir);
  assert.deepEqual(roles(dir), ['architect', 'tester', 'developer', 'developer']);
});

test('e2e security lead: a benign scan hit is printed, gitignored files are skipped, security-scan=0 and GATE: GO', () => {
  const secret = 'export const key = "' + AWS + '";\n';
  const dir = project({ ignore: 'dist/\nlocal/\n', files: { 'src/view.mjs': "export const render = (el, safe) => { el.innerHTML = safe; };\n", 'dist/ignored.js': secret, 'local/ignored.js': secret } });
  assert.equal(git(dir, 'ls-files', 'dist', 'local'), '', 'ignored files are not tracked');
  const c = conductor(dir);
  upToLock(dir, c);
  c.commit('developer', { 'src/add.mjs': IMPL }); c.record('developer', 'Implemented add.');
  c.ci('full'); c.record('code-reviewer', 'No findings.\nRISK: low'); c.record('auditor', 'OK.');
  c.ci('security');
  const scan = read(dir, logs('security/scan.txt'));
  assert.match(scan, /^src\/view\.mjs:1 \[html-sink\]/m); assert.doesNotMatch(scan, /ignored\.js|aws-access-key/);
  assert.equal(read(dir, logs('security/exit-codes.txt')), 'security-scan=0\n');
  c.record('security', 'Lead src/view.mjs:1 [html-sink]: render() takes pre-sanitized HTML from trusted callers; no untrusted source reaches it. Not a finding.');
  c.ci('final');
  assertGo(dir);
  assert.ok(existsSync(join(dir, 'dist/ignored.js')));
});

// v0.3.0: the in-job decision of the README reference workflow, extracted and run as documented (bash, BASE_SHA set).
function workflowDecision(dir, base) {
  const yml = /\x60\x60\x60yaml\n([\s\S]*?)\n\x60\x60\x60/.exec(readFileSync(join(KIT, 'README.md'), 'utf8'))[1];
  const lines = yml.split('- name: Gate conductor task PRs')[1].split('run: |\n')[1].split('\n');
  const indent = /^\s*/.exec(lines[0])[0].length;
  const script = lines.filter((l) => l.trim()).map((l) => l.slice(indent)).join('\n') + '\n';
  return spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...ENV, BASE_SHA: base } });
}
// Next task ID as the conductor and the decompose skill compute it: highest T-<n> folder under docs/tasks/ on the default branch, plus one.
function nextId(dir, ref = 'main') {
  const folders = git(dir, 'ls-tree', '--name-only', '-d', ref + ':docs/tasks') .split('\n').filter(Boolean);
  const nums = folders.map((f) => /^T-(\d{3,})$/.exec(f)?.[1]).filter(Boolean).map(Number);
  return 'T-' + String(Math.max(0, ...nums) + 1).padStart(3, '0');
}
const PRD = '# PRD: demo\n\n## 1. add(a, b)\nAdds two numbers.\n\n## 2. Repeated keys\nWhen a key repeats, keep one value.\n';
const BRIEF = (t, title, extra = '') => '# ' + t + ': ' + title + '\n\n- Source: docs/prd.md §1\n- Depends on: none\n- Order: 1\n- Security: skip (pure in-process arithmetic)\n\n## Goal\n' + title + '.\n\n## Acceptance criteria\n1. ...\n\n## Non-goals / constraints\n## PRD references\n## Verification\n## Route\nconductor\n## Owner decisions\n' + (extra || '- none\n');

test('e2e decomposition route: PRD to briefs with Owner decisions, planning commit touches only briefs, gate not applicable, IDs continue after the highest', () => {
  const dir = project({ files: { 'docs/prd.md': PRD } });
  git(dir, 'switch', '-q', 'main');
  // A cancelled task keeps its ID: T-003 exists and is never reused.
  write(dir, 'docs/tasks/T-003/brief.md', BRIEF('T-003', 'cancelled task'));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'docs: earlier planning');
  const base = git(dir, 'rev-parse', 'main');
  git(dir, 'switch', '-q', '-c', 'plan/prd');
  assert.equal(nextId(dir), 'T-004');
  // Architect in decompose mode: draft briefs, ESCALATE with a DL-2 question, nothing committed.
  write(dir, 'docs/tasks/T-004/brief.md', BRIEF('T-004', 'add'));
  write(dir, 'docs/tasks/T-005/brief.md', BRIEF('T-005', 'repeated keys'));
  write(dir, '.kit/logs/plan-prd/reply-1.md', '1. Which value wins?\n   Options: A) last; B) first\n   Recommended: A\n   Confidence: medium (PRD silent)\n\nSTATUS: ESCALATE\n');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  // Owner answers; the architect records it; planning commit without a Role trailer.
  write(dir, 'docs/tasks/T-005/brief.md', BRIEF('T-005', 'repeated keys', '- Which value wins?: A) last value wins (owner, 2026-12-17)\n'));
  const changed = git(dir, 'status', '--porcelain', '-uall').split('\n').map((l) => l.slice(3));
  assert.ok(changed.every((p) => /^docs\/tasks\/[A-Za-z0-9_-]+\/brief\.md$/.test(p)), changed.join());
  git(dir, 'add', '--', ...changed); git(dir, 'commit', '-q', '-m', 'docs: decompose docs/prd.md into 2 task briefs');
  assert.equal(git(dir, 'rev-parse', 'HEAD~1'), base);
  assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['docs/tasks/T-004/brief.md', 'docs/tasks/T-005/brief.md']);
  assert.equal(git(dir, 'log', '-1', '--format=%(trailers:key=Role,valueonly)').trim(), '', 'planning commit has no Role trailer');
  assert.equal(git(dir, 'ls-files', 'docs/tasks').includes('task.md'), false, 'no task.md written by planning');
  for (const t of ['T-004', 'T-005']) { const b = read(dir, 'docs/tasks/' + t + '/brief.md'); assert.match(b, /^## Owner decisions$/m); assert.doesNotMatch(b, /^---/); }
  assert.match(read(dir, 'docs/tasks/T-005/brief.md'), /\(owner, 2026-12-17\)/);
  const w = workflowDecision(dir, base); assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /not a conductor task PR, gate not applicable\./);
  assert.equal(nextId(dir, 'HEAD'), 'T-006', 'IDs continue after the highest and are never reused');
  // Negative that the gate is meant to catch: a planning commit that also writes a task.md makes the PR a task PR,
  // and the strict gate then fails it (no role commits).
  const tasky = dir; write(tasky, 'docs/tasks/T-004/task.md', '# T-004\n\nSecurity: skip\n');
  git(tasky, 'add', '-A'); git(tasky, 'commit', '-q', '-m', 'docs: planning with a task.md');
  const wt = workflowDecision(tasky, base); assert.equal(wt.status, 1, wt.stdout);
  assert.match(wt.stdout, /FAIL commits for architect, tester, developer exist/); assert.match(wt.stdout, /GATE: NO-GO/);
});

test('e2e decomposition finding: a planning commit that also touches code but no task.md is not caught by the gate (review only)', () => {
  const dir = project({ files: { 'docs/prd.md': PRD } });
  git(dir, 'switch', '-q', 'main'); const base = git(dir, 'rev-parse', 'main');
  git(dir, 'switch', '-q', '-c', 'plan/prd');
  write(dir, 'docs/tasks/T-001/brief.md', BRIEF('T-001', 'add')); write(dir, 'src/extra.mjs', 'export const x = 1;\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'docs: decompose docs/prd.md into 1 task briefs');
  const w = workflowDecision(dir, base); assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /gate not applicable/);
});

test('e2e brief to architect to GO: Security read from brief.md, architect creates task.md, pipeline to GATE: GO; brief edit gives NO-GO', () => {
  const dir = project();
  git(dir, 'switch', '-q', 'main');
  write(dir, 'docs/tasks/' + T + '/brief.md', '# T-001: add\n\n- Source: docs/prd.md §1\n- Security: required (exercises the security stages)\n\n## Goal\nadd(a, b) returns the sum.\n\n## Owner decisions\n- none\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'docs: decompose docs/prd.md into 1 task briefs');
  const base = git(dir, 'rev-parse', 'main');
  git(dir, 'branch', '-D', 'task/' + T + '-add'); git(dir, 'switch', '-q', '-c', 'task/' + T + '-add');
  assert.equal(existsSync(join(dir, 'docs/tasks/' + T + '/task.md')), false, 'conductor does not create task.md');
  ok(tracker(dir, 'open', T), 'open without --security reads the brief');
  const open = JSON.parse(read(dir, logs('events.jsonl')).split('\n')[0]);
  assert.equal(open.security, 'required'); assert.equal(open.securitySource, 'docs/tasks/T-001/brief.md');
  const c = conductor(dir);
  c.commit('architect', { ['docs/tasks/' + T + '/task.md']: TASK('\nSource: docs/tasks/T-001/brief.md\n'), 'src/add.mjs': STUB }); c.record('architect', 'Created task.md from the brief. Security: required.');
  const tester = c.commit('tester', { 'test/add.test.mjs': TEST }); c.record('tester', 'Added tests.');
  c.ci('red'); c.record('test-reviewer', 'OK.\nLOCK_SHA: ' + tester); c.lock(tester);
  c.commit('developer', { 'src/add.mjs': IMPL }); c.record('developer', 'Implemented add.');
  fromCiFull(dir, c);
  assertGo(dir);
  assert.equal(git(dir, 'diff', '--name-only', base, 'HEAD', '--', 'docs/tasks/T-001/brief.md'), '', 'brief unchanged');
  const w = workflowDecision(dir, base); assert.equal(w.status, 0, w.stdout + w.stderr); assert.match(w.stdout, /GATE: GO/);
  const tip = git(dir, 'rev-parse', 'HEAD');
  // Negative: rebuild the branch with the brief edit folded into the architect commit (same message and trailer).
  git(dir, 'switch', '-q', 'main'); git(dir, 'branch', '-D', 'task/' + T + '-add');
  const [ac, tc, dc] = git(dir, 'rev-list', '--reverse', base + '..' + tip).split('\n');
  git(dir, 'switch', '-q', '-c', 'neg-brief', base); git(dir, 'cherry-pick', '-n', ac);
  write(dir, 'docs/tasks/T-001/brief.md', read(dir, 'docs/tasks/T-001/brief.md') + 'Edited.\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-C', ac); git(dir, 'cherry-pick', tc, dc);
  const n = workflowDecision(dir, base); assert.equal(n.status, 1, n.stdout);
  assert.match(n.stdout, /FAIL no brief\.md changed .*\(changed: docs\/tasks\/T-001\/brief\.md\)/); assert.match(n.stdout, /GATE: NO-GO/);
});

test('e2e brief with missing Security: open fails with a clear message and writes nothing', () => {
  for (const sec of ['', 'required | skip   <!-- one concrete value -->']) {
    const dir = project(); git(dir, 'switch', '-q', 'main');
    write(dir, 'docs/tasks/' + T + '/brief.md', '# T-001: add\n\n' + (sec ? '- Security: ' + sec + '\n' : '') + '\n## Goal\nx\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'docs: brief');
    const r = tracker(dir, 'open', T); assert.equal(r.status, 1);
    assert.match(r.stderr, /brief\.md has no concrete "Security: required" or "Security: skip" line/);
    assert.equal(existsSync(join(dir, logs('events.jsonl'))), false);
  }
});
