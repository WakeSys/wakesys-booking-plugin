import { execSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';

const args = process.argv.slice(2);
const version = args.find((a) => !a.startsWith('--'));
// CDN-only release: tag and push so jsDelivr serves the bundle, without
// publishing to npm. jsDelivr serves public GitHub repos directly, so the
// script-tag integration needs only a pushed tag.
const skipNpm = args.includes('--no-npm');

if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('usage: npm run release -- <x.y.z> [--no-npm]');
  process.exit(1);
}

const sh = (cmd) => execSync(cmd, { stdio: 'inherit' });
const out = (cmd) => execSync(cmd, { encoding: 'utf-8' }).trim();

if (out('git status --porcelain')) throw new Error('working tree is dirty');
if (out('git rev-parse --abbrev-ref HEAD') !== 'main') throw new Error('not on main');

// Fail fast, before anything irreversible. Pushing the tag and then dying on
// an unauthenticated publish leaves a released tag with no package behind it.
if (!skipNpm) {
  try {
    execSync('npm whoami', { stdio: 'ignore' });
  } catch {
    throw new Error(
      'not logged in to npm — run `npm login`, or pass --no-npm to tag for the CDN only',
    );
  }
}

// --allow-same-version: package.json may already be at the version being
// released (e.g. re-running a release after a failed CDN verification), and
// that must not be treated as an error.
sh(`npm version ${version} --no-git-tag-version --allow-same-version`);
sh('npm run build');
sh('npm test');

// Keep the documented CDN URL in step with the version being tagged.
const readme = readFileSync('README.md', 'utf-8').replace(
  /wakesys-booking-plugin@v?\d+\.\d+\.\d+\//g,
  `wakesys-booking-plugin@v${version}/`,
);
writeFileSync('README.md', readme);

// package-lock.json too: npm version bumps both manifests, and leaving the
// lockfile unstaged means every release ends with a dirty tree — which the
// clean-tree guard at the top would then abort the NEXT release on.
sh('git add package.json package-lock.json dist README.md CHANGELOG.md');
sh(`git commit -m "release: v${version}"`);
sh(`git tag v${version}`);
sh('git push && git push --tags');

if (skipNpm) {
  console.log('--no-npm: skipping npm publish (CDN/git-dependency release only)');
} else {
  // --provenance requires an OIDC token from a supported CI runner and errors
  // outright when run from a workstation, so it is opt-in via CI rather than
  // unconditional.
  sh(process.env.CI ? 'npm publish --provenance' : 'npm publish');
}

// jsDelivr's /gh/ endpoint is case-sensitive on the org segment, and an
// exact pin must use the tag name itself (v-prefixed) — `@1.0.0` 404s
// against a tag named `v1.0.0`.
const url = `https://cdn.jsdelivr.net/gh/WakeSys/wakesys-booking-plugin@v${version}/dist/plugin.js`;
// jsDelivr needs a few minutes to resolve a freshly pushed tag for the first
// time; 60s was not enough for either of the first two releases.
for (let i = 1; i <= 24; i++) {
  const res = await fetch(url);
  if (res.ok && (await res.text()).includes(`v${version}`)) {
    console.log(`CDN verified: ${url}`);
    await purgeMajorAlias();
    process.exit(0);
  }
  console.log(`CDN not ready (attempt ${i}/24), retrying in 15s...`);
  await new Promise((r) => setTimeout(r, 15000));
}
throw new Error(
  `CDN did not serve v${version} at ${url}. The tag pushed successfully, so check\n` +
  `the URL shape or propagation rather than the push. The org segment is\n` +
  `case-sensitive and the version segment must match the tag name; if both look\n` +
  `right, jsDelivr may simply still be resolving the new tag — re-check the URL\n` +
  `manually before assuming the release failed.`,
);

// Most parks load `@<major>` (README), which jsDelivr caches for days. Purging
// it right after the release makes the new version reach them now, not next week.
async function purgeMajorAlias() {
  const major = version.split('.')[0];
  const path = `gh/WakeSys/wakesys-booking-plugin@${major}/dist/plugin.js`;
  const res = await fetch(`https://purge.jsdelivr.net/${path}`);
  console.log(`Purged @${major} on jsDelivr: HTTP ${res.status}`);
  for (let i = 1; i <= 8; i++) {
    const served = await fetch(`https://cdn.jsdelivr.net/${path}`);
    if (served.ok && (await served.text()).includes(`v${version}`)) {
      console.log(`@${major} serves v${version}`);
      return;
    }
    console.log(`@${major} not serving v${version} yet (attempt ${i}/8), retrying in 15s...`);
    await new Promise((r) => setTimeout(r, 15000));
  }
  console.log(`@${major} still serves an older version; purge it by hand: https://purge.jsdelivr.net/${path}`);
}
