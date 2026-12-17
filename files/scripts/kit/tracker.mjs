#!/usr/bin/env node
// Process tracker of the kit: records pipeline stages and checks the final gate. Runtime state lives in .kit/logs/<T>/ (gitignored).
// Pure Node ESM, zero dependencies, stack-agnostic. Usage: see USAGE below.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const USAGE = 'usage: node scripts/kit/tracker.mjs <command>\n'
  + '  check                                 verify the installed kit: .kit/lock.json hashes, no shadow role cards, .cursorignore\n'
  + '  open <T> [--security <required|skip>] create .kit/logs/<T>/ and write the open event; Security comes from\n'
  + '                                        docs/tasks/<T>/brief.md, or from --security (the owner\'s answer) when there is no brief\n'
  + '  lock <T> <sha>                        record the reviewed test commit\n'
  + '  record <T> <stage> [--file <path>]    read a subagent reply from <path> (default: stdin); save the report and the stage event\n'
  + '  gate <T|--auto> [--no-evidence]       check the invariants; print GATE: GO (exit 0) or GATE: NO-GO (exit 1)\n'
  + '                                        --auto takes <T> from the one docs/tasks/<T>/task.md the branch changed\n'
  + '                                        --no-evidence skips the checks that need .kit/logs/ (gitignored, absent in CI)';
const STAGES = ['architect', 'tester', 'ci-red', 'test-reviewer', 'developer', 'ci-full', 'code-reviewer', 'auditor', 'ci-security', 'security', 'ci-final'];
const SECURITY_STAGES = ['ci-security', 'security'];
const WRITERS = ['architect', 'tester', 'developer'];
const CI_DIRS = { red: 'ci-red', full: 'ci-full', final: 'ci-final', security: 'ci-security' };
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
// A field starts a line or follows whitespace or sentence punctuation; a status followed by " |" is the unfilled template.
// Field names are case-sensitive (STATUS, LOCK_SHA, RISK), so prose such as "git status: done" never counts.
const field = (name, value) => new RegExp('(?:^|[\\s.!?:;>*\x60])' + name + ':\\s*(' + value + ')\\b(?!\\s*\\|)', 'gm');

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
function opened(t) { checkId(t); const o = readEvents(t).find((e) => e.type === 'open'); if (!o) fail('task ' + t + ' is not open (run: open ' + t + ')'); return o; }
function kitVersion() { try { return JSON.parse(readFileSync('.kit/lock.json', 'utf8')).kit.version; } catch { return null; } }

// Git history and diffs for the readonly checkers, refreshed by open, record and lock. diff-since-lock.patch appears once a lock is recorded.
// diff-stat.txt summarizes the changed files; manifest.txt, written last, lists every file in .kit/logs/<T>/ with its size in bytes.
function writeGitContext(t, base, lockSha) {
  const out = (text) => (text ? text + '\n' : '');
  const log = base ? tryGit('log', '--stat', '--format=fuller', base + '..HEAD') : null;
  writeFileSync(dirOf(t) + '/git-log.txt', log ? out(log) : '(no commits yet)\n');
  writeFileSync(dirOf(t) + '/diff-full.patch', out(base && tryGit('diff', base + '..HEAD')));
  const locked = lockSha && tryGit('rev-parse', '--verify', lockSha + '^{commit}');
  if (locked) writeFileSync(dirOf(t) + '/diff-since-lock.patch', out(tryGit('diff', lockSha + '..HEAD')));
  const stat = (from, label) => '## ' + label + ' (' + from + '..HEAD)\n' + (out(tryGit('diff', '--name-status', from + '..HEAD')) || '(no changes)\n');
  writeFileSync(dirOf(t) + '/diff-stat.txt', (base ? stat(base, 'task') : '') + (locked ? '\n' + stat(lockSha, 'since LOCK_SHA') : ''));
  const files = readdirSync(dirOf(t), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => dirOf(t) + '/' + relative(dirOf(t), join(e.parentPath, e.name)).split(sep).join('/')).filter((p) => p !== dirOf(t) + '/manifest.txt').sort();
  writeFileSync(dirOf(t) + '/manifest.txt', files.map((p) => statSync(p).size + '\t' + p).join('\n') + '\n');
}
const refreshContext = (t) => writeGitContext(t, opened(t).head, lastLock(t));

// The concrete Security value of a brief or task file; null when the line is missing or still the literal "required | skip".
const securityOf = (file) => (existsSync(file) ? /^[\s>*_-]*Security[*_\s]*:[*_\s\x60]*(required|skip)\b(?!\s*\|)/im.exec(readFileSync(file, 'utf8'))?.[1] ?? null : null);

// Security comes from docs/tasks/<T>/brief.md when it exists; a task without a brief takes --security from the owner's answer.
function open(t, args) {
  checkId(t);
  const given = args.includes('--security') ? args[args.indexOf('--security') + 1] : null;
  if (args.includes('--security') && !['required', 'skip'].includes(given)) fail('--security takes required or skip');
  const brief = 'docs/tasks/' + t + '/brief.md';
  let sec = given; let source = 'owner (--security)';
  if (existsSync(brief)) {
    sec = securityOf(brief) || fail(brief + ' has no concrete "Security: required" or "Security: skip" line');
    if (given && given !== sec) fail('--security ' + given + ' conflicts with ' + brief + ' (Security: ' + sec + ')');
    source = brief;
  } else if (!given) fail('no ' + brief + ': ask the owner whether security review is required or skip, then run open ' + t + ' --security <required|skip>');
  if (existsSync(dirOf(t) + '/events.jsonl')) fail('task ' + t + ' is already open');
  const commands = existsSync('AGENTS.md') ? /^## Commands[ \t]*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync('AGENTS.md', 'utf8'))?.[1] ?? '' : '';
  if (commands.includes('<command')) fail('AGENTS.md ## Commands still holds a <command ...> placeholder; write each command, or none');
  const head = tryGit('rev-parse', 'HEAD') || fail('not a git repository with at least one commit');
  const branch = tryGit('rev-parse', '--abbrev-ref', 'HEAD');
  mkdirSync(dirOf(t) + '/reports', { recursive: true });
  writeFileSync(dirOf(t) + '/log.md', '# Task ' + t + '\n\n- security: ' + sec + ' (source: ' + source + ')\n- branch: ' + branch + '\n- base HEAD: ' + head + '\n- kit: ' + (kitVersion() || 'unknown') + '\n- opened: ' + now() + '\n\n');
  appendFileSync(dirOf(t) + '/events.jsonl', JSON.stringify({ ts: now(), type: 'open', task: t, security: sec, securitySource: source, branch, head, kit: kitVersion() }) + '\n');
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

function record(t, stage, args) {
  opened(t);
  if (!STAGES.includes(stage)) fail('unknown stage ' + stage + ' (valid: ' + STAGES.join(', ') + ')');
  const file = args[0] === '--file' ? args[1] || fail('record: --file needs a path') : null;
  if (args.length > (file ? 2 : 0)) fail('record: unexpected argument ' + args.join(' '));
  if (file && !existsSync(file)) fail('record: no such file ' + file);
  const text = readFileSync(file ?? 0, 'utf8');
  const statuses = [...text.matchAll(field('STATUS', 'DONE|BLOCK|ESCALATE'))];
  if (!statuses.length) fail('record: reply has no "STATUS: DONE|BLOCK|ESCALATE"');
  const status = statuses.at(-1)[1];
  // LOCK_SHA and RISK belong to test-reviewer and code-reviewer only; prose in other stages' replies never becomes stage metadata.
  const lockSha = stage === 'test-reviewer' ? [...text.matchAll(field('LOCK_SHA', '[0-9a-f]{7,40}'))].at(-1)?.[1] : undefined;
  const risk = stage === 'code-reviewer' ? [...text.matchAll(field('RISK', 'low|medium|high|LOW|MEDIUM|HIGH'))].at(-1)?.[1].toLowerCase() : undefined;
  if (stage === 'test-reviewer' && status === 'DONE' && !lockSha) fail('record: test-reviewer DONE needs "LOCK_SHA: <sha>"');
  if (stage === 'code-reviewer' && status === 'DONE' && !risk) fail('record: code-reviewer DONE needs "RISK: low|medium|high"');
  const headSha = tryGit('rev-parse', 'HEAD');
  // reports/<stage>.md is the latest reply; reports/<seq>-<stage>-<STATUS>.md keeps every reply, numbered across the task, never overwritten.
  const stages = readEvents(t).filter((e) => e.type === 'stage');
  const report = 'reports/' + String(stages.length + 1).padStart(2, '0') + '-' + stage + '-' + status + '.md';
  const blocks = stages.filter((e) => e.stage === stage && e.status === 'BLOCK').length + (status === 'BLOCK' ? 1 : 0);
  writeFileSync(dirOf(t) + '/' + report, text, { flag: 'wx' });
  writeFileSync(dirOf(t) + '/reports/' + stage + '.md', text);
  emit(t, { type: 'stage', stage, status, headSha, report, ...(risk && { risk }), ...(lockSha && { lockSha }) },
    stage + ' ' + status + ' head=' + (headSha || '').slice(0, 7) + (risk ? ' risk=' + risk : '') + (lockSha ? ' lock=' + lockSha.slice(0, 7) : '') + ' blocks=' + blocks + '/3 ' + report);
  refreshContext(t);
  console.log('record: ' + stage + ' ' + status + ' blocks=' + blocks + '/3 (' + report + ')');
}

// Commit history of the task: since the base HEAD recorded by open, else since the merge-base with a default branch, else everything.
function commits(base) {
  let from = base;
  if (!from) for (const c of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) { const m = tryGit('merge-base', 'HEAD', c); if (m && m !== tryGit('rev-parse', 'HEAD')) { from = m; break; } }
  const out = git('log', '--reverse', '--format=%H%x1f%P%x1f%B%x1e', ...(from ? [from + '..HEAD'] : ['HEAD']));
  let list = out.split('\x1e').map((s) => s.trim()).filter(Boolean).map((s) => { const [sha, parents, body] = s.split('\x1f'); return { sha, merge: parents.trim().includes(' '), roles: [...body.matchAll(/^Role:\s*(\S+)\s*$/gm)].map((m) => m[1]) }; });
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

// Collects PASS/FAIL lines; done() prints them and returns the exit code.
function checks() {
  const results = [];
  const check = (name, ok, why) => results.push({ name, ok: Boolean(ok), why: ok ? '' : ' (' + why + ')' });
  const done = (go = 'OK', nogo = 'FAILED') => {
    for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + r.why);
    const ok = results.every((r) => r.ok); console.log(ok ? go : nogo); return ok ? 0 : 1;
  };
  return { check, done };
}

// .cursorignore lines that hide .kit/logs/ from agents. Evidence files end in .txt, .md, .jsonl or .patch, so *.log patterns do not matter.
const logsHidden = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\/?\.kit(\/logs)?(\/|\/\*\*)?$/.test(l));

// Integrity of the installed kit, self-contained in the project: no kit checkout needed locally, in Cloud Agents or in CI.
function kitCheck() {
  const { check, done } = checks();
  let files = null; try { files = JSON.parse(readFileSync('.kit/lock.json', 'utf8')).files; } catch { /* reported below */ }
  if (!files || typeof files !== 'object') files = null;
  check('.kit/lock.json exists, is valid JSON and lists files', files, 'missing or invalid');
  const changed = Object.entries(files || {}).filter(([rel, h]) => !existsSync(rel) || createHash('sha256').update(readFileSync(rel)).digest('hex') !== h).map(([rel]) => rel);
  check('every managed file matches its SHA-256 in .kit/lock.json', files && !changed.length, changed.length ? 'missing or changed: ' + changed.join(', ') : 'no lock');
  const roles = Object.keys(files || {}).map((f) => /^\.cursor\/agents\/([\w.-]+)\.md$/.exec(f)?.[1].toLowerCase()).filter(Boolean);
  const shadows = (existsSync('.cursor/agents') ? readdirSync('.cursor/agents') : []).filter((f) => f.endsWith('.md') && !(('.cursor/agents/' + f) in (files || {}))).filter((f) => {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join('.cursor/agents', f), 'utf8'))?.[1] ?? '';
    return [f.slice(0, -3), /^name:\s*(\S+)/m.exec(fm)?.[1] ?? ''].some((n) => roles.includes(n.toLowerCase()));
  });
  check('no card in .cursor/agents/ shadows a kit role', !shadows.length, 'shadowing: ' + shadows.join(', '));
  const hidden = existsSync('.cursorignore') ? logsHidden(readFileSync('.cursorignore', 'utf8')) : [];
  check('.cursorignore does not hide .kit/logs/', !hidden.length, 'blocking lines: ' + hidden.join(', '));
  return done('CHECK: OK', 'CHECK: FAILED');
}

// The task of a branch, for CI: the single docs/tasks/<T>/task.md changed since the task base.
function autoTask() {
  const ids = [...new Set(names(commits(null).base, 'HEAD').map((p) => /^docs\/tasks\/([^/]+)\/task\.md$/.exec(p)?.[1]).filter(Boolean))];
  if (ids.length !== 1) fail('gate --auto: expected exactly one changed docs/tasks/<T>/task.md, found ' + (ids.join(', ') || 'none'));
  console.log('gate --auto: task ' + ids[0]); return ids[0];
}

function gate(t, args) {
  if (t === '--auto') t = autoTask();
  checkId(t); const evidence = !args.includes('--no-evidence');
  const { check, done } = checks();
  const taskFile = 'docs/tasks/' + t + '/task.md';
  const sec = securityOf(taskFile);
  check('task.md declares Security: required|skip', sec, taskFile + ' missing or has no Security line');
  const dirty = tryGit('status', '--porcelain');
  check('working tree is clean', dirty === '', dirty === null ? 'git failed' : 'uncommitted or untracked files: ' + dirty.split('\n').map((l) => l.slice(3)).join(', '));
  const open = evidence ? readEvents(t).find((e) => e.type === 'open') : null;
  const { list, base } = commits(open?.head); const roleOf = (r) => list.findIndex((c) => c.roles.includes(r));
  const idx = WRITERS.map(roleOf);
  check('commits for architect, tester, developer exist', idx.every((i) => i >= 0), 'missing Role trailer: ' + WRITERS.filter((r, k) => idx[k] < 0).join(', '));
  check('commit order is architect, tester, developer', idx.every((i) => i >= 0) && idx[0] < idx[1] && idx[1] < idx[2], 'wrong order');
  const lastOf = (r) => list.findLastIndex((c) => c.roles.includes(r));
  check('no architect or tester commit after the last developer commit', idx[2] >= 0 && lastOf('architect') < lastOf('developer') && lastOf('tester') < lastOf('developer'), 'the final task commit must be Role: developer');
  const badRole = list.filter((c) => !c.merge && !(c.roles.length === 1 && WRITERS.includes(c.roles[0])));
  check('every task commit has exactly one Role trailer: architect, tester or developer', !badRole.length, 'offending: ' + badRole.map((c) => c.sha.slice(0, 7)).join(', '));
  check('no commit made under the conductor trailer', !list.some((c) => c.roles.includes('conductor')), 'conductor commit found');
  let lockOk = false; try { JSON.parse(readFileSync('.kit/lock.json', 'utf8')); lockOk = true; } catch { /* reported below */ }
  check('.kit/lock.json exists and is valid JSON', lockOk, 'missing or invalid');
  const specEdits = list.filter((c) => !c.roles.includes('architect') && touched(c.sha).some((p) => p.startsWith('docs/tasks/')));
  check('docs/tasks/ changed only by architect commits', specEdits.length === 0, 'changed by ' + specEdits.map((c) => c.sha.slice(0, 7)).join(', '));
  // Protected: AGENTS.md, the kit folders and every managed file in .kit/lock.json; other paths such as .github/workflows/ stay project-owned.
  let locked = []; try { locked = Object.keys(JSON.parse(readFileSync('.kit/lock.json', 'utf8')).files || {}); } catch { /* reported above */ }
  const prot = names(base, 'HEAD').filter((p) => p === 'AGENTS.md' || locked.includes(p) || ['.cursor/', '.kit/', 'scripts/kit/'].some((d) => p.startsWith(d)));
  check('no protected process file changed in the task', prot.length === 0, 'changed: ' + prot.join(', '));
  // One task per PR: every docs/tasks/ change is inside docs/tasks/<T>/, and brief.md (the planning input) is read-only.
  const taskDocs = names(base, 'HEAD').filter((p) => p.startsWith('docs/tasks/'));
  const foreign = taskDocs.filter((p) => !p.startsWith('docs/tasks/' + t + '/'));
  check('the PR changes docs/tasks/ only inside docs/tasks/' + t + '/', !foreign.length, 'other task paths: ' + foreign.join(', '));
  const briefs = taskDocs.filter((p) => /^docs\/tasks\/[^/]+\/brief\.md$/.test(p));
  check('no brief.md changed (briefs are read-only in a task PR; fix them in a separate docs-only PR)', !briefs.length, 'changed: ' + briefs.join(', '));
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
  return done('GATE: GO', 'GATE: NO-GO');
}

try {
  const [cmd, t, ...rest] = process.argv.slice(2);
  if (cmd === 'check' && !t) process.exit(kitCheck());
  if (!['open', 'lock', 'record', 'gate'].includes(cmd) || !t) { console.error(USAGE); process.exit(2); }
  if (cmd === 'open') open(t, rest); else if (cmd === 'lock') lock(t, rest[0]); else if (cmd === 'record') record(t, rest[0], rest.slice(1));
  else process.exit(gate(t, rest));
} catch (e) {
  if (!(e instanceof Fail)) throw e;
  console.error('tracker: ' + e.message); process.exit(1);
}
