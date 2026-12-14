#!/usr/bin/env node
// Mirrors one released source tree to the public repository and opens its GitHub release.
//
// Why a squashed commit per release and not the private history: older private commits
// carry test data that named real accounts, and the public repo must only ever receive
// trees that passed the gates below. Never force-push: the public history is append-only.
//
// Run after `npm run build:store && npm run package:store` on the exact commit uploaded
// to the Chrome Web Store:   npm run release:public            (dry run, prints the plan)
//                            npm run release:public -- --push  (commit, tag, push, release)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PUBLIC_REPO = 'kizilovv/csboard-extension';
const STORE_URL = 'https://chromewebstore.google.com/detail/csboard-tool-for-cs2-trad/lbaohfibjjcofpfcljmmffenioebpipl';
const push = process.argv.includes('--push');
const root = resolve(import.meta.dirname, '..');

const run = (cmd, args, opts = {}) =>
  (execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }) ?? '').trim();
const fail = (message) => { console.error(`[release:public] ${message}`); process.exit(1); };

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const tag = `v${version}`;
const commit = run('git', ['rev-parse', 'HEAD']);
if (run('git', ['status', '--porcelain']) !== '') fail('the source tree must be clean');

const releases = join(root, 'artifacts/releases');
const zipName = `csboard-extension-${version}-store.zip`;
const zip = join(releases, zipName);
const provenancePath = `${zip}.json`;
if (!existsSync(zip) || !existsSync(`${zip}.sha256`) || !existsSync(provenancePath)) {
  fail(`run npm run build:store && npm run package:store first (${zipName} missing)`);
}
const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
if (provenance.sourceCommit !== commit || provenance.sourceDirty !== false ||
    provenance.profile !== 'store' || provenance.publishable !== true) {
  fail(`${zipName} is not a clean Store build of HEAD ${commit}`);
}
const zipSha = createHash('sha256').update(readFileSync(zip)).digest('hex');

// Secret gate over exactly the files that will be published.
const work = mkdtempSync(join(tmpdir(), 'csboard-public-'));
const tree = join(work, 'tree');
run('sh', ['-c', `mkdir -p "${tree}" && git archive HEAD | tar -x -C "${tree}"`]);
const DENY = [
  /BEGIN [A-Z ]*PRIVATE KEY/,
  /\bd["']?\s*:\s*["'][A-Za-z0-9_-]{40,}/,  // JWK private part, quoted or not
  /\b(?:157\.180\.63\.142|95\.217\.106\.61)\b/, // our hosts
  /\b[a-z0-9-]+\.(?:svc\.cluster\.local|internal)(?:[:/'"`]|$)/m, // cluster/internal hostnames
  /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk_live_[A-Za-z0-9]{10,}/,
  /steamLoginSecure=\d{17}/,
];
// Throwaway test-only key pair: exempt from the JWK-private-part pattern only.
const JWK_D = DENY[1];
const ALLOW_JWK_D = new Set(['tests/fixtures/gateway-portfolio-sync-v1.json', 'tests/fixtures/generate-gateway-fixture.mjs']);
const hits = [];
const walk = (dir, rel = '') => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { walk(path, name); continue; }
    if (/^\.env/.test(entry.name) || /\.(pem|key|crx)$/.test(entry.name)) { hits.push(`${name}: forbidden file`); continue; }
    const text = readFileSync(path, 'latin1');
    for (const re of DENY) {
      if (re === JWK_D && ALLOW_JWK_D.has(name)) continue;
      if (re.test(text)) hits.push(`${name}: ${re}`);
    }
  }
};
walk(tree);
try {
  run('gitleaks', ['dir', tree, '--config', join(tree, '.gitleaks.toml'), '--no-banner', '--redact', '--exit-code', '1'], { stdio: 'inherit' });
} catch (error) {
  if (error.code === 'ENOENT') fail('gitleaks is required (https://github.com/gitleaks/gitleaks)');
  hits.push('gitleaks reported findings (review them; allow-list reviewed test-only files in .gitleaks.toml)');
}
if (hits.length) {
  rmSync(work, { recursive: true, force: true });
  fail(`secret gate failed:\n  ${hits.join('\n  ')}`);
}

// Public clone: replace its tree with ours, one commit on top of main.
const pub = join(work, 'public');
run('gh', ['repo', 'clone', PUBLIC_REPO, pub, '--', '-q']);
const g = (...args) => run('git', args, { cwd: pub });
if (g('tag', '-l', tag) !== '') fail(`${tag} already exists in ${PUBLIC_REPO}`);
for (const entry of readdirSync(pub)) if (entry !== '.git') rmSync(join(pub, entry), { recursive: true, force: true });
cpSync(tree, pub, { recursive: true });
g('add', '-A');
const changed = g('status', '--porcelain');
if (changed === '') fail('public main already has this exact tree; tag it by hand if the tag is missing');
g('commit', '-q', '-m', `Release ${version}\n\nThe source of the build live in the Chrome Web Store.\nSource commit: ${commit}`);

const notes = [
  `Source of CSBOARD ${version} as published in the [Chrome Web Store](${STORE_URL}).`,
  '',
  `\`${zipName}\` is built from this tag with \`npm run build:store && npm run package:store\`.`,
  `SHA-256: \`${zipSha}\``,
  '',
  'The Store copy differs from this zip only by what the Store adds itself: `update_url` in manifest.json and `_metadata/verified_contents.json`.',
].join('\n');

console.log(`[release:public] ${tag} -> ${PUBLIC_REPO}: ${changed.split('\n').length} paths changed, zip sha256 ${zipSha}`);
if (!push) {
  console.log(`[release:public] dry run; the commit is in ${pub}. Re-run with --push to publish.`);
  process.exit(0);
}
g('tag', '-a', tag, '-m', `CSBOARD ${version}`);
// One atomic push of main + tag: both land or neither. Fast-forward only; a rejection
// means someone else pushed: stop and look.
g('push', '--atomic', 'origin', 'HEAD:main', `refs/tags/${tag}`);
run('gh', ['release', 'create', tag, '-R', PUBLIC_REPO, '--title', tag, '--latest', '--notes', notes,
  zip, `${zip}.sha256`]);
rmSync(work, { recursive: true, force: true });
console.log(`[release:public] published ${tag}`);
