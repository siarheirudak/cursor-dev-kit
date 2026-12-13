#!/usr/bin/env node
// Minimal static security scan of a project: hardcoded secrets and high-risk code patterns. Leads for a human or the security role, not proofs.
// Pure Node ESM, zero dependencies. Usage: node scripts/kit/security-scan.mjs [targetDir]
// Exit 0 when the scan completed, whether or not it printed findings; exit 2 on a usage error or a missing directory.
// Inside a git work tree it scans the files git lists (tracked and untracked, minus ignored), so .gitignore applies; elsewhere it walks the directory.
// Always skips SKIP_DIRS (VCS, dependencies, build output, caches), scripts/kit/ (the kit's own scripts contain the patterns they search for), binary files and files over 1 MB.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.kit', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage', 'target', '.venv', 'venv', 'vendor', '__pycache__']);
const SKIP_PREFIX = ['scripts/kit/'];
const MAX_BYTES = 1024 * 1024;
const PLACEHOLDER = /example|placeholder|changeme|change-me|dummy|sample|your[_-]|xxx|\*\*\*|<[^>]*>|\$\{|process\.env|\.\.\./i;
const SECRETS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws-access-key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', /\b(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['api-key-sk', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['gitlab-token', /\bglpat-[0-9A-Za-z_-]{20,}/],
  ['db-url-password', /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@]+:[^@\s/]{4,}@/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
];
const ASSIGNED = /\b[\w.]*(secret|token|password|passwd|api[_-]?key|private[_-]?key)\w*["']?\s*[:=]\s*["'`](?<v>[^"'`\s]{12,})["'`]/gi;
const RISKS = [
  ['eval', /\beval\s*\(/],
  ['new-function', /\bnew\s+Function\s*\(/],
  ['string-timer', /\bset(Timeout|Interval)\s*\(\s*["'`]/],
  ['exec-template', /\b(exec|execSync)\s*\(\s*`[^`]*\$\{/],
  ['exec-concat', /\b(exec|execSync)\s*\(\s*["'][^"']*["']\s*\+/],
  ['shell-true', /\bshell\s*:\s*true\b/],
  ['html-sink', /dangerouslySetInnerHTML|\.(innerHTML|outerHTML)\s*[+]?=|document\.write(ln)?\s*\(/],
  ['tls-verify-off', /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED["']?\s*[=:]\s*["']?0/],
];

const skipped = (rel) => rel.split('/').slice(0, -1).some((d) => SKIP_DIRS.has(d)) || SKIP_PREFIX.some((p) => rel.startsWith(p));

function* walk(dir, root) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = relative(root, join(dir, e.name)).split(sep).join('/');
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !skipped(rel + '/')) yield* walk(join(dir, e.name), root); }
    else if (e.isFile()) yield rel;
  }
}

// Paths relative to root, '/'-separated: from git inside a work tree, else from a directory walk.
function listFiles(root) {
  let out;
  try { out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 }); } catch { return [...walk(root, root)]; }
  return out.split('\0').filter((rel) => rel && !skipped(rel));
}

function scan(root) {
  const findings = []; let files = 0;
  for (const rel of listFiles(root)) {
    const full = join(root, rel); const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > MAX_BYTES) continue;
    const buf = readFileSync(full);
    if (buf.subarray(0, 8000).includes(0)) continue;
    files += 1;
    buf.toString('utf8').split('\n').forEach((text, i) => {
      for (const [id, re] of SECRETS) if (re.test(text)) findings.push({ rel, line: i + 1, id, shown: '(value hidden)' });
      for (const a of text.matchAll(ASSIGNED)) if (!PLACEHOLDER.test(a.groups.v)) findings.push({ rel, line: i + 1, id: 'assigned-secret', shown: '(value hidden)' });
      for (const [id, re] of RISKS) if (re.test(text)) findings.push({ rel, line: i + 1, id, shown: text.trim().slice(0, 120) });
    });
  }
  return { files, findings };
}

const [dir, extra] = process.argv.slice(2);
const help = dir === '--help' || dir === '-h';
if (help || extra) { console.error('usage: node scripts/kit/security-scan.mjs [targetDir]'); process.exit(help ? 0 : 2); }
const root = resolve(dir || process.cwd());
if (!existsSync(root) || !statSync(root).isDirectory()) { console.error('security-scan: not a directory: ' + root); process.exit(2); }
const { files, findings } = scan(root);
console.log('security-scan: ' + files + ' files scanned, ' + findings.length + ' finding(s)');
for (const f of findings) console.log(f.rel + ':' + f.line + ' [' + f.id + '] ' + f.shown);
process.exit(0);
