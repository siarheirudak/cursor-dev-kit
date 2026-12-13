import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN = join(KIT, 'files/scripts/kit/security-scan.mjs');
// Fixtures are assembled at runtime so this file itself holds no token-shaped literals.
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const PEM = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
const BT = String.fromCharCode(96); const DOLLAR = String.fromCharCode(36);

const project = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-scan-'));
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
  return dir;
};
const scan = (dir, ...extra) => spawnSync(process.execPath, [SCAN, ...(dir ? [dir] : []), ...extra], { encoding: 'utf8' });

test('a clean project exits 0 and reports the number of scanned files', () => {
  const dir = project({ 'src/a.js': 'export const add = (a, b) => a + b;\n', 'README.md': '# Demo\n', 'src/cfg.js': 'const password = process.env.PASSWORD;\nconst apiKey = "your-api-key-here";\n' });
  const r = scan(dir); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /3 files scanned, 0 finding/);
});

test('secrets exit 0 and are reported with file:line and rule id, without printing the value', () => {
  const dir = project({ 'src/ok.js': 'const a = 1;\n', 'src/aws.js': 'const a = 1;\nconst k = "' + AWS + '";\n', 'deploy/key.txt': '\n\n' + PEM + '\nabc\n', 'src/gh.js': 'const t = "' + GH + '";\n',
    'src/cfg.js': 'const x = 1;\nconst dbPassword = "s3cr3t-Value-123";\n' });
  const r = scan(dir); assert.equal(r.status, 0); assert.match(r.stdout, /5 files scanned, 4 finding/);
  assert.match(r.stdout, /src\/aws\.js:2 \[aws-access-key\]/); assert.match(r.stdout, /deploy\/key\.txt:3 \[private-key\]/);
  assert.match(r.stdout, /src\/gh\.js:1 \[github-token\]/); assert.match(r.stdout, /src\/cfg\.js:2 \[assigned-secret\]/);
  assert.doesNotMatch(r.stdout, new RegExp(AWS + '|ghp_|s3cr3t-Value'));
});

test('high-risk patterns exit 0 with file:line and rule id', () => {
  const cases = { 'a.js': ['eval', 'const r = eval(input);'], 'b.js': ['new-function', 'const f = new Function("a", body);'], 'c.js': ['tls-verify-off', 'const o = { rejectUnauthorized: false };'],
    'd.js': ['exec-template', 'exec(' + BT + 'rm -rf ' + DOLLAR + '{dir}' + BT + ');'], 'e.jsx': ['html-sink', '<div dangerouslySetInnerHTML={{ __html: x }} />'], 'f.js': ['shell-true', 'spawn("ls", [], { shell: true });'] };
  for (const [file, [id, code]] of Object.entries(cases)) {
    const r = scan(project({ [file]: 'ok();\n' + code + '\n' })); assert.equal(r.status, 0, id); assert.ok(r.stdout.includes(file + ':2 [' + id + ']'), id + '\n' + r.stdout);
  }
});

test('.git/, node_modules/, .kit/, scripts/kit/ and binary files are skipped', () => {
  const bad = 'eval(x); // ' + AWS + '\n';
  const dir = project({ '.git/hooks/x.js': bad, 'node_modules/p/i.js': bad, '.kit/logs/T/out.log': bad, 'scripts/kit/tool.mjs': bad, 'src/ok.js': 'const ok = 1;\n' });
  writeFileSync(join(dir, 'img.bin'), Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from(bad)]));
  const r = scan(dir); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /1 files scanned/);
  const r2 = scan(project({ 'src/real.js': bad })); assert.equal(r2.status, 0); assert.match(r2.stdout, /src\/real\.js:1 \[eval\]/);
});

test('inside a git repo, gitignored files and build output are skipped while tracked and untracked files are scanned', () => {
  const bad = 'const k = "' + AWS + '";\n';
  const dir = project({ '.gitignore': 'secrets.local\n', 'dist/bundle.js': bad, 'secrets.local': bad, 'src/tracked.js': bad, 'src/new.js': bad, 'coverage/x.js': bad });
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: dir }).status, 0, a.join(' '));
  git('init', '-q'); git('add', '.gitignore', 'src/tracked.js');
  const r = scan(dir); assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /3 files scanned, 2 finding/);
  assert.match(r.stdout, /src\/tracked\.js:1 \[aws-access-key\]/); assert.match(r.stdout, /src\/new\.js:1 \[aws-access-key\]/);
  assert.doesNotMatch(r.stdout, /dist\/|secrets\.local|coverage\//);
});

test('build output and caches are skipped outside git too', () => {
  const bad = 'eval(x);\n';
  const r = scan(project({ 'dist/a.js': bad, 'build/b.js': bad, '.next/c.js': bad, 'vendor/d.js': bad, 'src/e.js': 'ok();\n' }));
  assert.equal(r.status, 0); assert.match(r.stdout, /1 files scanned, 0 finding/);
});

test('every assignment on a line is checked, and modern key formats are found', () => {
  const real = 'R3al' + '-T0ken-Value-99';
  const dir = project({ 'a.js': 'const c = { password: "your-password-here", token: "' + real + '" };\n', 'b.js': 'const c = { apiKey: "' + real + '", secret: "' + real + 'x" };\n',
    'c.js': 'const k = "sk-' + 'ant-api03-' + 'a1B2c3D4e5F6g7H8i9J0";\nconst p = "sk-' + 'proj-' + 'a1B2c3D4e5F6g7H8i9J0k1";\n',
    'd.js': 'const g = "AI' + 'za' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q";\nconst l = "gl' + 'pat-' + 'a1B2c3D4e5F6g7H8i9J0";\n',
    'e.env': 'DATABASE_URL=postgres' + '://user:pass1234@db.internal/app\nREDIS_URL=redis://localhost:6379\n' });
  const r = scan(dir); assert.equal(r.status, 0, r.stdout);
  const ids = (file) => r.stdout.split('\n').filter((l) => l.startsWith(file + ':')).map((l) => l.split(' ')[1]);
  assert.deepEqual(ids('a.js'), ['[assigned-secret]']); assert.deepEqual(ids('b.js'), ['[assigned-secret]', '[assigned-secret]']);
  assert.ok(r.stdout.includes('c.js:1 [api-key-sk]') && r.stdout.includes('c.js:2 [api-key-sk]'), r.stdout);
  assert.ok(r.stdout.includes('d.js:1 [google-api-key]') && r.stdout.includes('d.js:2 [gitlab-token]'), r.stdout);
  assert.deepEqual(ids('e.env'), ['[db-url-password]']);
  assert.doesNotMatch(r.stdout, /pass1234|R3al/);
});

test('targetDir defaults to the current directory; bad usage exits 2', () => {
  const dir = project({ 'x.js': 'eval(1);\n' });
  const r = spawnSync(process.execPath, [SCAN], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0); assert.match(r.stdout, /x\.js:1 \[eval\]/);
  assert.equal(scan(join(dir, 'missing')).status, 2); assert.equal(scan(dir, 'extra').status, 2);
});

test('security-scan.mjs is a small pure-Node script and does not flag itself once synced (scripts/kit/ is skipped)', () => {
  const text = spawnSync('cat', [SCAN], { encoding: 'utf8' }).stdout;
  assert.ok(text.startsWith('#!/usr/bin/env node\n')); assert.ok(text.split('\n').length < 150);
  assert.deepEqual([...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['node:child_process', 'node:fs', 'node:path']);
  const dir = project({ 'scripts/kit/security-scan.mjs': text, 'src/a.js': 'const a = 1;\n' });
  assert.equal(scan(dir).status, 0);
});
