// Deploys the site to Cloudflare (wrangler.toml) by hand. See docs/deploy.md.
//
//   npm run deploy               check, test, build and make it live
//   npm run deploy:preview       the same, but only upload it: prints a preview URL, nothing goes live
//   npm run deploy:promote       make the last preview from this machine live (the same upload, not a rebuild)
//
//   --skip-tests                 skip typecheck and npm test (for an urgent fix you've already tested)
//
// Deploys come from a clean `main` that matches GitHub, so the live site is always a pushed commit; each live
// deploy is tagged deploy-<date>-<time> in git. Undo with `npx wrangler rollback`.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The refs lookup production builds use: the site's own Worker (worker/src/site.ts). VIMONLINE_REFS_URL overrides it ('' for none). */
const REFS_URL = process.env.VIMONLINE_REFS_URL ?? '/api/refs';
const WRANGLER = 'wrangler@4.173.1';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const previewFile = join(root, 'node_modules', '.vimonline-last-preview.json');
const args = process.argv.slice(2);
const mode = args.includes('--promote') ? 'promote' : args.includes('--preview') ? 'preview' : 'live';
const skipTests = args.includes('--skip-tests');

const fail = (msg) => { console.error(`\ndeploy: ${msg}`); process.exit(1); };
const say = (msg) => console.log(`\ndeploy: ${msg}`);
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

/** Run a command with its output shown; stop if it fails. */
function run(cmd, cmdArgs, extraEnv = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', env: { ...env, ...extraEnv } });
  if (r.status !== 0) fail(`${cmd} ${cmdArgs[0]} failed`);
}

/** Run wrangler and return the events it writes to its output file (ND-JSON). */
function wrangler(wArgs) {
  const dir = mkdtempSync(join(tmpdir(), 'vimonline-deploy-'));
  const out = join(dir, 'out.ndjson');
  try {
    run('npx', ['--yes', WRANGLER, ...wArgs], { WRANGLER_OUTPUT_FILE_PATH: out });
    return existsSync(out)
      ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkCommit() {
  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') fail('deploy from main (git switch main)');
  if (git('status', '--porcelain')) fail('commit or stash your changes first: a deploy must be a commit');
  git('fetch', '--quiet', 'origin', 'main');
  const [here, there] = [git('rev-parse', 'HEAD'), git('rev-parse', 'origin/main')];
  if (here !== there) fail('main differs from origin/main: push (or pull) first, so the deploy is on GitHub');
  return { sha: here.slice(0, 12), subject: git('log', '-1', '--format=%s') };
}

function testAndBuild() {
  if (skipTests) say('skipping tests (--skip-tests)');
  else {
    run('npm', ['run', 'typecheck']);
    run('npm', ['test']);
  }
  say(REFS_URL ? `building with the refs lookup at ${REFS_URL}` : 'building without a refs lookup');
  run('npm', ['run', 'build'], { VITE_GIT_REFS_URL: REFS_URL });
}

/** Tag the deployed commit, so `git tag -l 'deploy-*'` is the deploy history. */
function tagDeploy(sha) {
  const tag = 'deploy-' + new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  git('tag', tag, sha);
  run('git', ['push', '--quiet', 'origin', tag]);
  say(`tagged ${sha} as ${tag}`);
}

if (mode === 'promote') {
  if (!existsSync(previewFile)) fail('no preview from this machine: run npm run deploy:preview first');
  const preview = JSON.parse(readFileSync(previewFile, 'utf8'));
  say(`making version ${preview.versionId} live (commit ${preview.sha}, uploaded ${preview.at})`);
  wrangler(['versions', 'deploy', `${preview.versionId}@100%`, '--yes', '--message', preview.message]);
  rmSync(previewFile);
  tagDeploy(preview.sha);
  say('live.');
} else {
  const { sha, subject } = checkCommit();
  testAndBuild();
  const message = `${subject} (${sha})`.slice(0, 100);
  if (mode === 'preview') {
    const events = wrangler(['versions', 'upload', '--tag', sha, '--message', message]);
    const upload = events.find((e) => e.type === 'version-upload');
    if (!upload?.version_id) fail("uploaded, but couldn't read the version id from wrangler's output");
    writeFileSync(previewFile, JSON.stringify({
      versionId: upload.version_id, sha, message, at: new Date().toISOString(),
    }, null, 2) + '\n');
    say(`uploaded version ${upload.version_id}; nothing is live yet.\n`
      + `  Preview: ${upload.preview_url ?? '(see the URL above)'}\n`
      + '  Make it live: npm run deploy:promote');
  } else {
    wrangler(['deploy', '--tag', sha, '--message', message]);
    tagDeploy(sha);
    say('live.');
  }
}
