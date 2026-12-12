#!/usr/bin/env node
// Minimal static security scan of a project: hardcoded secrets and high-risk code patterns. Leads for a human or the security role, not proofs.
// Pure Node ESM, zero dependencies. Usage: node scripts/kit/security-scan.mjs [targetDir]   (exit 0: clean, 1: findings, 2: usage error)
// Skips .git/, node_modules/, .kit/, scripts/kit/ (the kit's own scripts contain the patterns they search for), binary files and files over 1 MB.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.kit']);
const SKIP_PREFIX = ['scripts/kit/'];
const MAX_BYTES = 1024 * 1024;
const PLACEHOLDER = /example|placeholder|changeme|change-me|dummy|sample|your[_-]|xxx|\*\*\*|<[^>]*>|\$\{|process\.env|\.\.\./i;
const SECRETS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws-access-key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', /\b(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['api-key-sk', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
];
const ASSIGNED = /\b[\w.]*(secret|token|password|passwd|api[_-]?key|private[_-]?key)\w*["']?\s*[:=]\s*["'`](?<v>[^"'`\s]{12,})["'`]/i;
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

function* walk(dir, root) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name); const rel = relative(root, full).split(sep).join('/');
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !SKIP_PREFIX.some((p) => (rel + '/').startsWith(p))) yield* walk(full, root); }
    else if (e.isFile() && statSync(full).size <= MAX_BYTES) yield [full, rel];
  }
}

function scan(root) {
  const findings = []; let files = 0;
  for (const [full, rel] of walk(root, root)) {
    const buf = readFileSync(full);
    if (buf.subarray(0, 8000).includes(0)) continue;
    files += 1;
    buf.toString('utf8').split('\n').forEach((text, i) => {
      for (const [id, re] of SECRETS) if (re.test(text)) findings.push({ rel, line: i + 1, id, shown: '(value hidden)' });
      const a = ASSIGNED.exec(text);
      if (a && !PLACEHOLDER.test(a.groups.v)) findings.push({ rel, line: i + 1, id: 'assigned-secret', shown: '(value hidden)' });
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
process.exit(findings.length ? 1 : 0);
