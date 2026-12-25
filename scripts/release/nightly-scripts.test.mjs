// Offline checks for the CE nightly scripts: git, date, node, pnpm, npx, codesign, hdiutil, unzip and gh are
// stubs, so nothing here builds, signs, uploads or publishes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = '0.1.0-nightly.20261118';
const record = (name) => `printf '%s' "${name}" >> "$CALL_LOG"; for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done; printf '\\n' >> "$CALL_LOG"`;
const STUBS = {
  git: 'case "$1" in tag) printf \'%s\' "${GIT_TAGS-}";; merge-base) exit "${GIT_ANCESTOR:-0}";; diff) printf \'%b\' "${GIT_DIFF-}";; esac',
  date: 'echo 20261118',
  node: 'case "$1" in *verify-update-manifest.js) exit "${VERIFY_EXIT:-0}";; esac',
  pnpm: '',
  npx: 'printf \'after_sign=%s update_url=%s\\n\' "$DESKTOP_ENABLE_AFTER_SIGN" "$DESKTOP_UPDATE_BASE_URL" >> "$CALL_LOG"',
  codesign: 'case "$*" in *"certificate leaf[subject.OU] = \\"${SIGNED_BY_TEAM-}\\""*) ;; --verify*) exit 3;; esac',
  hdiutil: '',
  unzip: '',
  shasum: 'echo sums',
  gh: '',
};

function run(script, env, { cwd = '', files = [] } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ce-nightly-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${record(name)}\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  mkdirSync(path.join(root, 'apps/desktop/scripts'), { recursive: true });
  mkdirSync(path.join(root, 'apps/desktop/release/build'), { recursive: true });
  for (const helper of ['create-ci-builder-config.sh', 'normalize-ce-builder-config.sh', 'verify-macos-artifact.sh']) {
    writeFileSync(path.join(root, 'apps/desktop/scripts', helper), `${record(helper)}\n`);
  }
  for (const file of files) writeFileSync(path.join(root, 'apps/desktop', file), 'x');
  cpSync(path.join(repoRoot, 'scripts/release'), path.join(root, 'scripts/release'), { recursive: true });
  const callLog = path.join(root, 'calls.log');
  writeFileSync(callLog, '');
  const output = path.join(root, 'github-output');
  const result = spawnSync('bash', [path.join(root, cwd, script)], {
    cwd: path.join(root, cwd),
    env: { PATH: `${bin}:/usr/bin:/bin`, CALL_LOG: callLog, GITHUB_OUTPUT: output, ...env },
    encoding: 'utf8',
  });
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: read(callLog).trimEnd().split('\n').filter(Boolean),
    outputs: Object.fromEntries(read(output).trimEnd().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2))),
    sums: read(path.join(root, 'apps/desktop/release/build/SHA256SUMS')),
  };
}

const gate = (env) =>
  run('scripts/release/resolve-nightly-gate.sh', { GITHUB_REF_NAME: 'main', GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'abc123', ...env });

const LAST_TAG = 'desktop-nightly-20261117.6.1';

test('the change gate names the nightly and skips only when no app file changed since the last nightly tag', () => {
  assert.deepEqual(gate({ GIT_TAGS: '' }).outputs, {
    should_run: 'true',
    nightly_date: '20261118',
    nightly_version: VERSION,
    nightly_tag: 'desktop-nightly-20261118.7.1',
  });
  const unchanged = gate({ GIT_TAGS: LAST_TAG, GIT_DIFF: '' });
  assert.equal(unchanged.outputs.should_run, 'false');
  assert.match(unchanged.stdout, /No app files changed since desktop-nightly-20261117\.6\.1/);
  assert.equal(gate({ GIT_TAGS: LAST_TAG, GIT_DIFF: 'apps/desktop/src/main.ts\\n' }).outputs.should_run, 'true');
  assert.equal(gate({ GIT_TAGS: LAST_TAG, GIT_ANCESTOR: '1' }).outputs.should_run, 'true');
});

test('the change gate skips nightlies whose changes are only docs, tests or other workflows', () => {
  const notApp = 'docs/guide.md\\nREADME.md\\napps/desktop/src/__tests__/a.spec.ts\\npackages/core/src/b.test.ts\\n.github/workflows/desktop-quality.yml\\n';
  assert.equal(gate({ GIT_TAGS: LAST_TAG, GIT_DIFF: notApp }).outputs.should_run, 'false');
  assert.equal(gate({ GIT_TAGS: LAST_TAG, GIT_DIFF: `${notApp}packages/core/src/b.ts\\n` }).outputs.should_run, 'true');
  assert.equal(gate({ GIT_TAGS: LAST_TAG, GIT_DIFF: 'docs/guide.md\\n.github/workflows/desktop-nightly.yml\\n' }).outputs.should_run, 'true');
});

test('the change gate refuses nightlies from any branch but main', () => {
  const result = gate({ GITHUB_REF_NAME: 'feat/x' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /may only be published from main; received feat\/x/);
  assert.deepEqual(result.outputs, {});
});

const SECRETS = {
  MAC_CSC_LINK: 'link', MAC_CSC_KEY_PASSWORD: 'kpw', MAC_CSC_PASSWORD: '',
  APPLE_ID: 'id', APPLE_APP_PASSWORD: 'pw', APPLE_TEAM_ID: 'team',
};
const preflight = (overrides) => run('scripts/release/check-nightly-release-secrets.sh', { ...SECRETS, ...overrides });

test('the secret preflight requires signing secrets, the Apple team and all-or-none notarization secrets, and no R2 secrets', () => {
  assert.match(preflight({}).stdout, /Apple notarization is enabled/);
  assert.equal(preflight({}).status, 0);
  assert.match(preflight({ APPLE_ID: '', APPLE_APP_PASSWORD: '' }).stdout, /notarization is disabled explicitly/);
  assert.equal(preflight({ MAC_CSC_KEY_PASSWORD: '', MAC_CSC_PASSWORD: 'pw' }).status, 0);
  for (const [overrides, message] of [
    [{ MAC_CSC_LINK: '' }, /refusing to create an unsigned nightly/],
    [{ MAC_CSC_KEY_PASSWORD: '' }, /refusing to create an unsigned nightly/],
    [{ APPLE_TEAM_ID: '' }, /Missing APPLE_TEAM_ID/],
    [{ APPLE_ID: '' }, /notarization configuration is partial/],
  ]) {
    const result = preflight(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  assert.doesNotMatch(preflight({ MAC_CSC_KEY_PASSWORD: '' }).stderr, /kpw|link/);
});

const pack = (overrides) =>
  run('../../scripts/release/package-nightly-macos.sh', {
    NIGHTLY_VERSION: VERSION, NIGHTLY_TAG: 'desktop-nightly-20261118.7.1', GITHUB_REPOSITORY: 'bitsentry-ai/desktop-ce',
    CSC_LINK: 'link', CSC_KEY_PASSWORD: 'kpw', APPLE_ID: 'id', APPLE_APP_PASSWORD: 'pw', APPLE_TEAM_ID: 'team', ...overrides,
  }, { cwd: 'apps/desktop' });

const RELEASE_URL = 'https://github.com/bitsentry-ai/desktop-ce/releases/download/desktop-nightly-20261118.7.1';

test('packaging refuses to build without the signing secrets', () => {
  for (const missing of [{ CSC_LINK: '' }, { CSC_KEY_PASSWORD: '' }]) {
    const result = pack(missing);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /Missing macOS signing secret/);
  }
});

test('packaging enables the notarization hook only with all three Apple secrets', () => {
  const full = pack({});
  assert.equal(full.status, 0);
  assert.equal(full.calls.at(-1), `after_sign=true update_url=${RELEASE_URL}`);
  assert.equal(full.calls.at(-2), 'npx electron-builder build --config electron-builder.ci.yml --mac --arm64 --publish never');
  assert.equal(pack({ APPLE_TEAM_ID: '' }).calls.at(-1), `after_sign=false update_url=${RELEASE_URL}`);
});

const ARTIFACTS = ['dmg', 'zip', 'dmg.blockmap', 'zip.blockmap'].map((ext) => `release/build/bitsentry-desktop-ce-${VERSION}-macos-aarch64.${ext}`);
const TEAM = 'ABCDE12345';
const verify = (signedByTeam, files = ARTIFACTS) =>
  run('../../scripts/release/verify-nightly-macos-artifact.sh', { NIGHTLY_VERSION: VERSION, APPLE_TEAM_ID: TEAM, SIGNED_BY_TEAM: signedByTeam }, { cwd: 'apps/desktop', files });

test('artifact verification refuses anything but our Developer ID signature before writing checksums', () => {
  const signed = verify(TEAM);
  assert.equal(signed.status, 0);
  assert.equal(signed.sums, 'sums\n');
  for (const signedByTeam of ['', 'ZYXWV98765']) {
    const result = verify(signedByTeam);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /without our Developer ID signature/);
    assert.equal(result.sums, '');
  }
  assert.equal(verify(TEAM, ARTIFACTS.slice(0, 3)).status, 1);
});

const publish = (env) =>
  run('../../scripts/release/publish-nightly-prerelease.sh', {
    NIGHTLY_TAG: 'desktop-nightly-20261118.7.1', NIGHTLY_VERSION: VERSION, GITHUB_REPOSITORY: 'bitsentry-ai/desktop-ce',
    GITHUB_SHA: 'abc123', ...env,
  }, { cwd: 'apps/desktop' });

test('the nightly is published only to a GitHub prerelease that is never marked latest, after manifest verification', () => {
  const result = publish({});
  assert.equal(result.status, 0);
  const files = [...ARTIFACTS.map((file) => file.replace('release/build/', '')), 'SHA256SUMS', 'latest-mac.yml'].map((file) => `release/build/${file}`).join(' ');
  assert.match(result.calls.at(-1), new RegExp(`^gh release create desktop-nightly-20261118\\.7\\.1 ${files.replaceAll('.', '\\.')} --repo bitsentry-ai/desktop-ce --target abc123 .* --prerelease --latest=false$`));
  assert.ok(!result.calls.some((call) => call.includes('upload-r2-artifacts')));
  const blocked = publish({ VERIFY_EXIT: '4' });
  assert.equal(blocked.status, 4);
  assert.deepEqual(blocked.calls.filter((call) => call.startsWith('gh ')), []);
});
