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
