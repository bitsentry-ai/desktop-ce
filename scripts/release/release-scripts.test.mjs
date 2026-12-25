// Offline checks for the CE release scripts: node, npx, gh and aws are stubs that only record their arguments,
// so nothing here builds, signs, uploads or publishes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHA = '0123456789abcdef0123456789abcdef01234567';

function stub(dir, name, body = '') {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/bash\nprintf '%s' "${name}" >> "$CALL_LOG"; for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done; printf '\\n' >> "$CALL_LOG"\n${body}\n`);
  chmodSync(file, 0o755);
}

const GH_STUB = `case "$1 $2" in
  "release view") printf '%s\\n' "\${GH_IS_DRAFT:-true}"; exit "\${GH_RELEASE_VIEW_EXIT:-1}";;
  "release download") shift 2; patterns=(); while [ $# -gt 0 ]; do case "$1" in --dir) dir="$2"; shift;; --pattern) patterns+=("$2"); shift;; esac; shift; done
    for p in "\${patterns[@]}"; do printf '%s' "\${GH_DOWNLOADED-x}" > "$dir/$p"; done;;
esac`;

// Stands in for Apple's check of the certificate chain: only a Developer ID of SIGNED_BY_TEAM meets the requirement.
const CODESIGN_STUB = `case "$*" in
  *"anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \\"\${SIGNED_BY_TEAM-}\\""*) ;;
  --verify*) exit 3;;
esac`;

function run(script, args, env, { cwd = '', nodeFailsOn = '', files = {} } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ce-release-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(path.join(root, 'apps/desktop/scripts'), { recursive: true });
  cpSync(path.join(repoRoot, 'scripts/release'), path.join(root, 'scripts/release'), { recursive: true });
  for (const helper of ['create-ci-builder-config.sh', 'normalize-ce-builder-config.sh', 'verify-macos-artifact.sh']) {
    writeFileSync(path.join(root, 'apps/desktop/scripts', helper), `printf '%s' "${helper}" >> "$CALL_LOG"; printf ' skip_signature=%s' "\${DESKTOP_SKIP_SIGNATURE_CHECK-unset}" >> "$SKIP_LOG"; for a in "$@"; do printf ' %s' "$a" >> "$CALL_LOG"; done; printf '\\n' >> "$CALL_LOG"\n`);
  }
  stub(bin, 'node', nodeFailsOn ? `case "$1" in *${nodeFailsOn}) exit 3;; esac` : '');
  stub(bin, 'npx', `printf 'signing after_sign=%s apple_id=%s apple_password=%s team=%s update_url=%s artifact=%s\\n' "$DESKTOP_ENABLE_AFTER_SIGN" "\${APPLE_ID-unset}" "\${APPLE_APP_PASSWORD-unset}" "\${APPLE_TEAM_ID-unset}" "$DESKTOP_UPDATE_BASE_URL" "$DESKTOP_ARTIFACT_NAME" >> "$CALL_LOG"`);
  stub(bin, 'gh', GH_STUB);
  stub(bin, 'codesign', CODESIGN_STUB);
  stub(bin, 'aws', `printf 'checksums=%s/%s\\n' "$AWS_REQUEST_CHECKSUM_CALCULATION" "$AWS_RESPONSE_CHECKSUM_VALIDATION" >> "$CALL_LOG"`);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  const callLog = path.join(root, 'calls.log');
  writeFileSync(callLog, '');
  const output = path.join(root, 'github-output');
  const result = spawnSync('bash', [path.join(root, cwd, script), ...args], {
    cwd: path.join(root, cwd),
    env: { PATH: `${bin}:/usr/bin:/bin`, CALL_LOG: callLog, SKIP_LOG: path.join(root, 'skip.log'), GITHUB_OUTPUT: output, ...env },
    encoding: 'utf8',
  });
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  return {
    status: result.status,
    stderr: result.stderr,
    calls: read(callLog).trimEnd().split('\n').filter(Boolean),
    outputs: Object.fromEntries(read(output).trimEnd().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2))),
    body: read(path.join(root, cwd, 'release-body.md')),
    skipLog: read(path.join(root, 'skip.log')),
  };
}

const metadata = (channel, ref, version = '0.2.0') =>
  run('scripts/release/resolve-ce-release-metadata.sh', [], {
    RELEASE_VERSION: version,
    RELEASE_CHANNEL: channel,
    BASE_URL: 'https://downloads.example',
    GITHUB_REF_NAME: ref,
    GITHUB_SHA: SHA,
    GITHUB_REPOSITORY: 'bitsentry-ai/desktop-ce',
  });

test('metadata maps each channel to its prefix and publication flag', () => {
  assert.deepEqual(metadata('stable', 'main').outputs, {
    release_tag: 'desktop-ce-v0.2.0',
    release_version: '0.2.0',
    release_display_version: 'v0.2.0',
    release_channel: 'stable',
    artifact_prefix: 'desktop-ce/releases',
    artifact_version_segment: 'desktop-ce-v0.2.0',
    artifact_base_url: 'https://downloads.example/desktop-ce/releases',
    publish_release_metadata: 'true',
    asset_base_url: 'https://github.com/bitsentry-ai/desktop-ce/releases/download/desktop-ce-v0.2.0',
  });
  const beta = metadata('beta', 'feat/a:b@c').outputs;
  assert.equal(beta.artifact_prefix, 'desktop-ce/beta/feat-a-b-c');
  assert.equal(beta.artifact_version_segment, SHA);
  assert.equal(beta.publish_release_metadata, 'true');
  assert.equal(beta.asset_base_url, 'https://github.com/bitsentry-ai/desktop-ce/releases/download/desktop-ce-v0.2.0');
  const preview = metadata('preview', 'main').outputs;
  assert.equal(preview.artifact_prefix, 'desktop-ce/previews/main');
  assert.equal(preview.publish_release_metadata, 'false');
  assert.equal(preview.asset_base_url, '');
});

test('metadata refuses stable releases off main and malformed versions', () => {
  const offMain = metadata('stable', 'feat/a');
  assert.equal(offMain.status, 1);
  assert.match(offMain.stderr, /Stable CE releases can only be published from main/);
  assert.deepEqual(offMain.outputs, {});
  const malformed = metadata('beta', 'main', '1.2');
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Invalid CE release version: 1\.2/);
});

const signing = (skip, env = {}) =>
  run('../../scripts/release/package-ce-macos.sh', ['arm64', 'aarch64', 'arm64'], {
    ARTIFACT_BASE_URL: 'https://downloads.example/desktop-ce/beta/main',
    SKIP_NOTARIZE_INPUT: skip,
    APPLE_ID: 'id',
    APPLE_APP_PASSWORD: 'password',
    APPLE_TEAM_ID: 'team',
    CSC_LINK: 'link',
    CSC_KEY_PASSWORD: 'kpw',
    ...env,
  }, { cwd: 'apps/desktop' });

test('macOS packaging drops Apple credentials and the afterSign hook only when notarization is skipped', () => {
  const skipped = signing('true');
  assert.equal(skipped.status, 0);
  assert.deepEqual(skipped.calls.slice(-2), [
    'npx electron-builder build --config electron-builder.ci.yml --mac --arm64 --publish never',
    'signing after_sign=false apple_id=unset apple_password=unset team=unset update_url=https://downloads.example/desktop-ce/beta/main/macos/arm64 artifact=bitsentry-desktop-ce-${version}-macos-aarch64.${ext}',
  ]);
  for (const notarize of ['false', '']) {
    assert.match(signing(notarize).calls.at(-1), /^signing after_sign=true apple_id=id apple_password=password team=team /);
  }
});

test('macOS packaging refuses to build without the signing secrets', () => {
  for (const missing of [{ CSC_LINK: '' }, { CSC_KEY_PASSWORD: '' }, { APPLE_TEAM_ID: '' }]) {
    const result = signing('true', missing);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
    assert.match(result.stderr, /Missing macOS signing secret/);
  }
});

test('macOS verification accepts only our own Developer ID, and never skips the signature check', () => {
  const verifySignature = (signedByTeam, team = 'ABCDE12345') =>
    run('../../scripts/release/verify-developer-id.sh', ['BitSentry-Desktop.app'], {
      SIGNED_BY_TEAM: signedByTeam,
      APPLE_TEAM_ID: team,
      DESKTOP_SKIP_SIGNATURE_CHECK: 'true',
    }, { cwd: 'apps/desktop' });
  const signed = verifySignature('ABCDE12345');
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(signed.skipLog, ' skip_signature=false');
  for (const [signer, signedByTeam] of [['ad-hoc or self-signed', ''], ['another team', 'ZYXWV98765']]) {
    const result = verifySignature(signedByTeam);
    assert.equal(result.status, 1, signer);
    assert.match(result.stderr, /without our Developer ID signature/);
  }
  assert.match(verifySignature('', '').stderr, /APPLE_TEAM_ID must hold/);
});

const REPO = 'bitsentry-ai/desktop-ce';
const TAG = 'desktop-ce-v0.2.0';
const ASSET_BASE_URL = `https://github.com/${REPO}/releases/download/${TAG}`;
const releaseEnv = (channel, env = {}) => ({
  BITSENTRY_RELEASE_CHANNEL: channel,
  ARTIFACT_PREFIX: 'desktop-ce/beta/main',
  ARTIFACT_VERSION_SEGMENT: SHA,
  ASSET_BASE_URL,
  RELEASE_TAG: TAG,
  GITHUB_REPOSITORY: REPO,
  GH_RELEASE_VIEW_EXIT: '0',
  ...env,
});
const verify = 'node apps/desktop/scripts/dist/verify-update-manifest.js';
const upload = 'node apps/desktop/scripts/dist/upload-r2-artifacts.js';
const build = 'apps/desktop/release/build';
const draftCheck = `gh release view ${TAG} --repo ${REPO} --json isDraft --jq .isDraft`;
const prune = (platform) => `node apps/desktop/scripts/dist/prune-r2-channel.js --channel-dir desktop-ce/beta/main/${platform} --keep-segment ${SHA} --grace-hours 1`;

test('macOS beta files go to the GitHub release after the feed is checked to point there, and nothing goes to R2', () => {
  const beta = run('scripts/release/upload-ce-macos-artifacts.sh', ['x64', 'x86_64', '0.2.0'], releaseEnv('beta'));
  const files = ['dmg', 'zip', 'dmg.blockmap', 'zip.blockmap'].map((ext) => `${build}/bitsentry-desktop-ce-0.2.0-macos-x86_64.${ext}`).join(' ');
  assert.equal(beta.status, 0);
  assert.deepEqual(beta.calls, [
    `${verify} --manifest ${build}/channel-feed/latest-mac.yml --artifact-root ${build} --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix ${ASSET_BASE_URL}`,
    draftCheck,
    `gh release upload ${TAG} ${files} --repo ${REPO} --clobber`,
  ]);
});

test('files on a published release are never replaced', () => {
  const published = run('scripts/release/upload-ce-linux-artifacts.sh', ['x64', 'x86_64', 'latest-linux.yml', '0.2.0'], releaseEnv('stable', { GH_IS_DRAFT: 'false' }));
  assert.equal(published.calls.at(-1), `gh release upload ${TAG} ${build}/bitsentry-desktop-ce-0.2.0-linux-x86_64.AppImage --repo ${REPO}`);
});

test('macOS previews go to R2 with the raw manifest, then older previews of the branch are deleted', () => {
  const preview = run('scripts/release/upload-ce-macos-artifacts.sh', ['x64', 'x86_64', '0.2.0'], releaseEnv('preview'));
  const files = ['dmg', 'zip', 'dmg.blockmap', 'zip.blockmap', 'latest-mac.yml'].map((ext) => `--include ${ext === 'latest-mac.yml' ? ext : `bitsentry-desktop-ce-0.2.0-macos-x86_64.${ext}`}`).join(' ');
  assert.deepEqual(preview.calls, [
    `${verify} --manifest ${build}/latest-mac.yml --artifact-root ${build} --required-artifact-prefix bitsentry-desktop-ce-`,
    `${upload} --root ${build} --prefix desktop-ce/beta/main/macos/x64/${SHA} ${files} --if-no-files-found error`,
    prune('macos/x64'),
  ]);
});

const exe = 'bitsentry-desktop-ce-0.2.0-windows-x86_64.exe';
const windows = (channel, env = {}) =>
  run('scripts/release/upload-ce-windows-artifacts.sh', ['0.2.0'], releaseEnv(channel, env), {
    files: { [`${build}/${exe}`]: 'x', [`${build}/${exe}.blockmap`]: 'x' },
  });

test('Windows release files are downloaded back from GitHub and compared with the local build', () => {
  const stable = windows('stable');
  assert.equal(stable.status, 0);
  assert.deepEqual(stable.calls.slice(1, 3), [draftCheck, `gh release upload ${TAG} ${build}/${exe} ${build}/${exe}.blockmap --repo ${REPO} --clobber`]);
  assert.match(stable.calls[3], new RegExp(`^gh release download ${TAG} --repo ${REPO} --dir \\S+ --pattern ${exe.replaceAll('.', '\\.')} --pattern ${exe.replaceAll('.', '\\.')}\\.blockmap$`));
  const mismatch = windows('stable', { GH_DOWNLOADED: 'y' });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match the local build; the feed was not published/);
});

test('Windows previews verify the uploaded R2 objects, then delete older previews of the branch', () => {
  const preview = windows('preview');
  assert.equal(preview.status, 0);
  assert.equal(preview.calls[2], `node apps/desktop/scripts/dist/verify-r2-artifacts.js --manifest ${build}/latest.yml --object-prefix desktop-ce/beta/main/windows/x64/${SHA} --exe ${build}/${exe} --blockmap ${build}/${exe}.blockmap`);
  assert.equal(preview.calls[3], `${upload} --root ${build} --prefix desktop-ce/beta/main/windows/x64/${SHA} --include latest.yml --if-no-files-found error`);
  assert.equal(preview.calls[4], prune('windows/x64'));
});

test('Linux uses the per-architecture feed manifest', () => {
  const beta = run('scripts/release/upload-ce-linux-artifacts.sh', ['arm64', 'aarch64', 'latest-linux-arm64.yml', '0.2.0'], releaseEnv('beta'));
  assert.equal(beta.calls[0], `${verify} --manifest ${build}/channel-feed/latest-linux-arm64.yml --artifact-root ${build} --required-artifact-prefix bitsentry-desktop-ce- --required-path-prefix ${ASSET_BASE_URL}`);
  assert.equal(beta.calls.at(-1), `gh release upload ${TAG} ${build}/bitsentry-desktop-ce-0.2.0-linux-aarch64.AppImage --repo ${REPO} --clobber`);
  const preview = run('scripts/release/upload-ce-linux-artifacts.sh', ['arm64', 'aarch64', 'latest-linux-arm64.yml', '0.2.0'], releaseEnv('preview'));
  assert.deepEqual(preview.calls.slice(1), [
    `${upload} --root ${build} --prefix desktop-ce/beta/main/linux/arm64/${SHA} --include bitsentry-desktop-ce-0.2.0-linux-aarch64.AppImage --include latest-linux-arm64.yml --if-no-files-found error`,
    prune('linux/arm64'),
  ]);
});

test('uploads stop before any upload when manifest verification fails', () => {
  for (const channel of ['beta', 'preview']) {
    for (const [script, args] of [
      ['upload-ce-macos-artifacts.sh', ['arm64', 'aarch64', '0.2.0']],
      ['upload-ce-windows-artifacts.sh', ['0.2.0']],
      ['upload-ce-linux-artifacts.sh', ['x64', 'x86_64', 'latest-linux.yml', '0.2.0']],
    ]) {
      const result = run(`scripts/release/${script}`, args, releaseEnv(channel), { nodeFailsOn: 'verify-update-manifest.js' });
      assert.equal(result.status, 3, `${channel} ${script}`);
      assert.deepEqual(result.calls.filter((call) => call.includes('upload')), [], `${channel} ${script}`);
    }
  }
});

const draft = (channel, releaseExists) =>
  run('scripts/release/create-ce-draft-release.sh', [], {
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: SHA,
    RELEASE_TAG: TAG,
    RELEASE_VERSION: '0.2.0',
    RELEASE_CHANNEL: channel,
    GH_RELEASE_VIEW_EXIT: releaseExists ? '0' : '1',
  });

test('the release starts as a draft, a prerelease unless stable, and an existing release is reused', () => {
  const create = `gh release create ${TAG} --repo ${REPO} --draft --target ${SHA} --title BitSentry Desktop CE 0.2.0 --notes Build files upload here. The release is published when every requested platform has built.`;
  assert.deepEqual(draft('beta', false).calls, [`gh release view ${TAG} --repo ${REPO}`, `${create} --prerelease`]);
  assert.equal(draft('stable', false).calls[1], create);
  const existing = draft('beta', true);
  assert.equal(existing.status, 0);
  assert.deepEqual(existing.calls, [`gh release view ${TAG} --repo ${REPO}`]);
});

const publish = (channel) =>
  run('scripts/release/publish-ce-release-metadata.sh', [], {
    GITHUB_REPOSITORY: REPO,
    RELEASE_TAG: TAG,
    RELEASE_VERSION: '0.2.0',
    RELEASE_CHANNEL: channel,
    ARTIFACT_BASE_URL: 'https://downloads.example/desktop-ce/releases',
  });

test('publishing takes the release out of draft, and only stable becomes the latest release', () => {
  const edit = `gh release edit ${TAG} --repo ${REPO} --title BitSentry Desktop CE 0.2.0 --notes-file release-body.md --draft=false`;
  assert.deepEqual(publish('beta').calls, [edit]);
  const stable = publish('stable');
  assert.deepEqual(stable.calls, [`${edit} --prerelease=false --latest`]);
  assert.match(stable.body, /^## BitSentry Desktop CE 0\.2\.0\n\nChannel: stable\n\nThe installers are attached to this release\.\n/);
  assert.match(stable.body, /- Linux arm64: https:\/\/downloads\.example\/desktop-ce\/releases\/linux\/arm64\/latest-linux-arm64\.yml\n$/);
});

const FEED = `version: 0.2.0\nfiles:\n  - url: ${ASSET_BASE_URL}/bitsentry-desktop-ce-0.2.0-macos-aarch64.zip\n`;
const feeds = (files) =>
  run('scripts/release/publish-ce-feeds.sh', ['ce-feeds'], {
    ARTIFACT_PREFIX: 'desktop-ce/beta/main',
    ASSET_BASE_URL,
    R2_ACCOUNT_ID: 'account',
    R2_BUCKET: 'bucket',
  }, { files });

test('each feed goes to R2 and replaces the build folders under it, which now live on GitHub', () => {
  const result = feeds({ 'ce-feeds/ce-feed-linux-x64/latest-linux.yml': FEED, 'ce-feeds/ce-feed-macos-arm64/latest-mac.yml': FEED });
  assert.equal(result.status, 0);
  const endpoint = '--endpoint-url https://account.r2.cloudflarestorage.com';
  assert.deepEqual(result.calls.filter((call) => call.startsWith('checksums=')), Array(4).fill('checksums=when_required/when_required'));
  assert.deepEqual(result.calls.filter((call) => !call.startsWith('checksums=')), [
    `aws s3 cp ce-feeds/ce-feed-linux-x64/latest-linux.yml s3://bucket/desktop-ce/beta/main/linux/x64/latest-linux.yml ${endpoint} --content-type text/yaml; charset=utf-8 --cache-control no-store, max-age=0`,
    `aws s3 rm s3://bucket/desktop-ce/beta/main/linux/x64/ --recursive --exclude * --include */* ${endpoint}`,
    `aws s3 cp ce-feeds/ce-feed-macos-arm64/latest-mac.yml s3://bucket/desktop-ce/beta/main/macos/arm64/latest-mac.yml ${endpoint} --content-type text/yaml; charset=utf-8 --cache-control no-store, max-age=0`,
    `aws s3 rm s3://bucket/desktop-ce/beta/main/macos/arm64/ --recursive --exclude * --include */* ${endpoint}`,
  ]);
});

test('feeds are refused when they do not point to the GitHub release, or are missing or ambiguous', () => {
  for (const [files, message] of [
    [{}, /No CE feeds were handed over/],
    [{ 'ce-feeds/ce-feed-macos-arm64/latest-mac.yml': FEED.replace(ASSET_BASE_URL, 'https://downloads.example/x') }, /does not point to https:\/\/github\.com/],
    [{ 'ce-feeds/ce-feed-macos-arm64/latest-mac.yml': FEED, 'ce-feeds/ce-feed-macos-arm64/other.yml': FEED }, /Expected one feed/],
  ]) {
    const result = feeds(files);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(result.calls, []);
  }
});

test('package:publish stops with a pointer to the manual release workflow before building anything', () => {
  const result = spawnSync(process.execPath, ['scripts/refuse-package-publish.mjs'], {
    cwd: path.join(repoRoot, 'apps/desktop'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /"Desktop CE Release \(Manual\)" GitHub Actions workflow/);
  assert.match(result.stderr, /\.github\/workflows\/desktop-ce-release\.yml in bitsentry-ai\/desktop-ce/);
  assert.ok(existsSync(path.join(repoRoot, '.github/workflows/desktop-ce-release.yml')));
});
