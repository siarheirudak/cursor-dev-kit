#!/usr/bin/env node
// Process tracker of the kit: records pipeline stages and checks the final gate. Runtime state lives in .kit/logs/<T>/ (gitignored).
// Pure Node ESM, zero dependencies, stack-agnostic. Usage: see USAGE below.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const USAGE = 'usage: node scripts/kit/tracker.mjs <command>\n'
  + '  open <T> --security <required|skip>   create .kit/logs/<T>/ and write the open event\n'
  + '  lock <T> <sha>                        record the reviewed test commit\n'
  + '  record <T> <stage>                    read a subagent reply on stdin; save the report and the stage event\n'
  + '  gate <T> [--no-evidence]              check the invariants; print GATE: GO (exit 0) or GATE: NO-GO (exit 1)\n'
  + '                                        --no-evidence skips the checks that need .kit/logs/ (gitignored, absent in CI)';
const STAGES = ['architect', 'tester', 'ci-red', 'test-reviewer', 'developer', 'ci-full', 'code-reviewer', 'auditor', 'ci-security', 'security', 'ci-final'];
const SECURITY_STAGES = ['ci-security', 'security'];
const WRITERS = ['architect', 'tester', 'developer'];
const CI_DIRS = { red: 'ci-red', full: 'ci-full', final: 'ci-final', security: 'ci-security' };
const PROTECTED = (p) => p === 'AGENTS.md' || ['.cursor/', '.github/', '.kit/', 'scripts/kit/'].some((d) => p.startsWith(d));
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
// A field starts a line or follows whitespace or sentence punctuation; a status followed by " |" is the unfilled template.
const field = (name, value) => new RegExp('(?:^|[\\s.!?:;>*\x60])' + name + ':\\s*(' + value + ')\\b(?!\\s*\\|)', 'gim');

class Fail extends Error {}
const fail = (m) => { throw new Fail(m); };
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return null; } };
const isAncestor = (a, b) => { try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { stdio: 'ignore' }); return true; } catch { return false; } };
const names = (...range) => (tryGit('diff', '--name-only', ...range) || '').split('\n').filter(Boolean);
const now = () => new Date().toISOString();
const dirOf = (t) => '.kit/logs/' + t;
const readEvents = (t) => (existsSync(dirOf(t) + '/events.jsonl') ? readFileSync(dirOf(t) + '/events.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const lastLock = (t) => readEvents(t).filter((e) => e.type === 'lock').at(-1)?.lockSha || null;
function emit(t, event, line) {
  appendFileSync(dirOf(t) + '/events.jsonl', JSON.stringify({ ts: now(), ...event }) + '\n');
  appendFileSync(dirOf(t) + '/log.md', '- ' + now() + ' ' + line + '\n');
}
function checkId(t) { if (!/^[A-Za-z0-9_-]+$/.test(t || '')) fail('invalid task id (use letters, digits, - and _)'); }
function opened(t) { checkId(t); const o = readEvents(t).find((e) => e.type === 'open'); if (!o) fail('task ' + t + ' is not open (run: open ' + t + ' --security <required|skip>)'); return o; }
function kitVersion() { try { return JSON.parse(readFileSync('.kit/lock.json', 'utf8')).kit.version; } catch { return null; } }

// Git history and diffs for the readonly checkers, refreshed by open, record and lock. diff-since-lock.patch appears once a lock is recorded.
function writeGitContext(t, base, lockSha) {
  const out = (text) => (text ? text + '\n' : '');
  const log = base ? tryGit('log', '--stat', '--format=fuller', base + '..HEAD') : null;
  writeFileSync(dirOf(t) + '/git-log.txt', log ? out(log) : '(no commits yet)\n');
  writeFileSync(dirOf(t) + '/diff-full.patch', out(base && tryGit('diff', base + '..HEAD')));
  if (lockSha && tryGit('rev-parse', '--verify', lockSha + '^{commit}')) writeFileSync(dirOf(t) + '/diff-since-lock.patch', out(tryGit('diff', lockSha + '..HEAD')));
}
const refreshContext = (t) => writeGitContext(t, opened(t).head, lastLock(t));

function open(t, args) {
  checkId(t);
  const sec = args[args.indexOf('--security') + 1];
  if (!args.includes('--security') || !['required', 'skip'].includes(sec)) fail('--security <required|skip> is required');
  if (existsSync(dirOf(t) + '/events.jsonl')) fail('task ' + t + ' is already open');
  const head = tryGit('rev-parse', 'HEAD') || fail('not a git repository with at least one commit');
  const branch = tryGit('rev-parse', '--abbrev-ref', 'HEAD');
  mkdirSync(dirOf(t) + '/reports', { recursive: true });
  writeFileSync(dirOf(t) + '/log.md', '# Task ' + t + '\n\n- security: ' + sec + '\n- branch: ' + branch + '\n- base HEAD: ' + head + '\n- kit: ' + (kitVersion() || 'unknown') + '\n- opened: ' + now() + '\n\n');
  appendFileSync(dirOf(t) + '/events.jsonl', JSON.stringify({ ts: now(), type: 'open', task: t, security: sec, branch, head, kit: kitVersion() }) + '\n');
  writeGitContext(t, head, null);
  console.log('open: ' + t + ' (security ' + sec + ', base ' + head.slice(0, 7) + ')');
}

function lock(t, sha) {
  opened(t);
  const full = sha && tryGit('rev-parse', '--verify', sha + '^{commit}');
  if (!full) fail('lock: ' + sha + ' is not a git commit');
  emit(t, { type: 'lock', lockSha: full }, 'lock ' + full.slice(0, 7));
  refreshContext(t);
  console.log('lock: ' + full);
}

function record(t, stage) {
  opened(t);
  if (!STAGES.includes(stage)) fail('unknown stage ' + stage + ' (valid: ' + STAGES.join(', ') + ')');
  const text = readFileSync(0, 'utf8');
  const statuses = [...text.matchAll(field('STATUS', 'DONE|BLOCK|ESCALATE'))];
  if (!statuses.length) fail('record: reply has no "STATUS: DONE|BLOCK|ESCALATE"');
  const status = statuses.at(-1)[1].toUpperCase();
  const lockSha = [...text.matchAll(field('LOCK_SHA', '[0-9a-f]{7,40}'))].at(-1)?.[1];
  const risk = [...text.matchAll(field('RISK', 'low|medium|high'))].at(-1)?.[1].toLowerCase();
  const headSha = tryGit('rev-parse', 'HEAD');
  writeFileSync(dirOf(t) + '/reports/' + stage + '.md', text);
  emit(t, { type: 'stage', stage, status, headSha, ...(risk && { risk }), ...(lockSha && { lockSha }) },
    stage + ' ' + status + ' head=' + (headSha || '').slice(0, 7) + (risk ? ' risk=' + risk : '') + (lockSha ? ' lock=' + lockSha.slice(0, 7) : ''));
  refreshContext(t);
  console.log('record: ' + stage + ' ' + status);
}

// Commit history of the task: since the base HEAD recorded by open, else since the merge-base with a default branch, else everything.
function commits(base) {
  let from = base;
  if (!from) for (const c of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) { const m = tryGit('merge-base', 'HEAD', c); if (m && m !== tryGit('rev-parse', 'HEAD')) { from = m; break; } }
  const out = git('log', '--reverse', '--format=%H%x1f%B%x1e', ...(from ? [from + '..HEAD'] : ['HEAD']));
  let list = out.split('\x1e').map((s) => s.trim()).filter(Boolean).map((s) => { const [sha, body] = s.split('\x1f'); return { sha, roles: [...body.matchAll(/^Role:\s*(\S+)\s*$/gm)].map((m) => m[1]) }; });
  // Without a recorded base (CI), the task starts at its first commit with a Role trailer.
  if (!from && list.length) { const i = Math.max(0, list.findIndex((c) => c.roles.length)); from = i > 0 ? list[i - 1].sha : tryGit('rev-parse', '--verify', list[0].sha + '^') || EMPTY_TREE; list = list.slice(i); }
  return { list, base: from || EMPTY_TREE };
}
const touched = (sha) => (tryGit('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha) || '').split('\n').filter(Boolean);

// exit-codes.txt rows: [step, number | 'skipped' | NaN for an invalid line].
function exitCodes(file) {
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const m = /^([\w-]+)=(-?\d+|skipped)$/.exec(l); return m ? [m[1], m[2] === 'skipped' ? 'skipped' : Number(m[2])] : [l, NaN]; });
}

function gate(t, args) {
  checkId(t); const evidence = !args.includes('--no-evidence');
  const results = []; const check = (name, ok, why) => results.push({ name, ok: Boolean(ok), why: ok ? '' : ' (' + why + ')' });
  const taskFile = 'docs/tasks/' + t + '/task.md';
  const sec = existsSync(taskFile) ? /^[\s>*_-]*Security[*_\s]*:[*_\s\x60]*(required|skip)\b(?!\s*\|)/im.exec(readFileSync(taskFile, 'utf8'))?.[1] : null;
  check('task.md declares Security: required|skip', sec, taskFile + ' missing or has no Security line');
  const dirty = tryGit('status', '--porcelain', '--untracked-files=no');
  check('working tree is clean', dirty === '', dirty === null ? 'git failed' : 'uncommitted tracked changes');
  const open = evidence ? readEvents(t).find((e) => e.type === 'open') : null;
  const { list, base } = commits(open?.head); const roleOf = (r) => list.findIndex((c) => c.roles.includes(r));
  const idx = WRITERS.map(roleOf);
  check('commits for architect, tester, developer exist', idx.every((i) => i >= 0), 'missing Role trailer: ' + WRITERS.filter((r, k) => idx[k] < 0).join(', '));
  check('commit order is architect, tester, developer', idx.every((i) => i >= 0) && idx[0] < idx[1] && idx[1] < idx[2], 'wrong order');
  check('no commit made under the conductor trailer', !list.some((c) => c.roles.includes('conductor')), 'conductor commit found');
  let lockOk = false; try { JSON.parse(readFileSync('.kit/lock.json', 'utf8')); lockOk = true; } catch { /* reported below */ }
  check('.kit/lock.json exists and is valid JSON', lockOk, 'missing or invalid');
  const specEdits = list.filter((c) => !c.roles.includes('architect') && touched(c.sha).some((p) => p.startsWith('docs/tasks/')));
  check('docs/tasks/ changed only by architect commits', specEdits.length === 0, 'changed by ' + specEdits.map((c) => c.sha.slice(0, 7)).join(', '));
  const prot = names(base, 'HEAD').filter(PROTECTED);
  check('no protected process file changed in the task', prot.length === 0, 'changed: ' + prot.join(', '));
  const testers = list.filter((c) => c.roles.includes('tester'));
  let lockCommit = testers.at(-1)?.sha || null; let lockWhy = lockCommit ? '' : 'no Role: tester commit';
  if (evidence) {
    const lk = lastLock(t);
    if (!lk) { lockCommit = null; lockWhy = 'no lock event'; } else if (!isAncestor(lk, 'HEAD')) { lockCommit = null; lockWhy = 'lock is not an ancestor of HEAD'; } else lockCommit = lk;
  }
  const upTo = lockCommit ? testers.filter((c) => isAncestor(c.sha, lockCommit)) : [];
  const testFiles = new Set(upTo.flatMap((c) => touched(c.sha)));
  const broken = lockCommit ? names(lockCommit, 'HEAD').filter((p) => testFiles.has(p)) : [];
  check('files changed by tester are unchanged after the test lock', lockCommit && broken.length === 0, broken.length ? 'changed after lock: ' + broken.join(', ') : lockWhy);
  if (evidence) {
    const events = readEvents(t);
    check('events.jsonl has an open event matching task.md', open && sec && open.security === sec, 'missing open event or security differs');
    const need = STAGES.filter((s) => sec === 'required' || !SECURITY_STAGES.includes(s));
    for (const s of need) {
      const last = events.filter((e) => e.type === 'stage' && e.stage === s).at(-1);
      check('stage ' + s + ' latest STATUS is DONE', last?.status === 'DONE', last ? 'latest is ' + last.status : 'not recorded');
      check('report reports/' + s + '.md exists', existsSync(dirOf(t) + '/reports/' + s + '.md'), 'missing');
    }
    const lk = events.filter((e) => e.type === 'lock').at(-1);
    check('lock event holds a commit that is an ancestor of HEAD', lk && isAncestor(lk.lockSha, 'HEAD'), lk ? 'not an ancestor of HEAD' : 'no lock event');
    for (const [mode] of Object.entries(CI_DIRS).filter(([m]) => m !== 'security' || sec === 'required')) {
      const rows = exitCodes(dirOf(t) + '/' + mode + '/exit-codes.txt');
      const valid = rows && rows.length > 0 && rows.every(([, c]) => !Number.isNaN(c));
      const pass = (c) => c === 0 || c === 'skipped';
      const ok = valid && (mode === 'red'
        ? rows.some(([n, c]) => n === 'test' && Number.isInteger(c) && c !== 0) && rows.every(([n, c]) => n === 'test' || pass(c))
        : rows.some(([, c]) => c === 0) && rows.every(([, c]) => pass(c)));
      const rule = mode === 'red' ? 'test non-zero, others 0 or skipped' : 'every entry 0 or skipped, at least one 0';
      check(mode + '/exit-codes.txt ' + rule, ok, rows ? rows.map(([n, c]) => n + '=' + c).join(' ') || 'empty' : 'missing');
    }
  }
  for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + r.why);
  const go = results.every((r) => r.ok);
  console.log(go ? 'GATE: GO' : 'GATE: NO-GO'); return go ? 0 : 1;
}

try {
  const [cmd, t, ...rest] = process.argv.slice(2);
  if (!['open', 'lock', 'record', 'gate'].includes(cmd) || !t) { console.error(USAGE); process.exit(2); }
  if (cmd === 'open') open(t, rest); else if (cmd === 'lock') lock(t, rest[0]); else if (cmd === 'record') record(t, rest[0]);
  else process.exit(gate(t, rest));
} catch (e) {
  if (!(e instanceof Fail)) throw e;
  console.error('tracker: ' + e.message); process.exit(1);
}
