import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const runtimeDirectory = await mkdtemp(path.join(tmpdir(), 'credential-runtime-'));
after(() => rm(runtimeDirectory, { recursive: true, force: true }));
const runtimePath = path.join(runtimeDirectory, 'store.mjs');
const storePath = fileURLToPath(new URL('../../packages/desktop-cli/dist/runtime/plugin-credentials-store.js', import.meta.url));
const cipherPath = fileURLToPath(new URL('../../packages/desktop-cli/dist/runtime/keychainPluginCredentialCipher.js', import.meta.url));

// Bundle the built public store for Node, as the standalone CLI does. Only the
// external OS keychain is replaced; locking, encryption and disk I/O are real.
await build({
  stdin: {
    contents: `
      import { LocalPluginCredentialsStore } from ${JSON.stringify(storePath)};
      import { keychainPluginCredentialCipher } from ${JSON.stringify(cipherPath)};
      export function createStore(directory, hang = false) {
        return new LocalPluginCredentialsStore(directory, () => {
          const cipher = keychainPluginCredentialCipher(directory,
            () => { throw new Error('Legacy fixture is not expected'); },
            () => ({ getPassword: () => '01'.repeat(32), setPassword: () => { throw new Error('Fixture key already exists'); } }));
          return { ...cipher, encrypt(...args) {
            if (hang) {
              process.stdout.write('holding');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            }
            // Slow keychain calls make writes overlap without startup timing.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
            return cipher.encrypt(...args);
          } };
        });
      }
    `,
    resolveDir: path.dirname(storePath),
    loader: 'js',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['electron'],
  outfile: runtimePath,
});

const moduleUrl = pathToFileURL(runtimePath).href;
const { createStore } = await import(moduleUrl);

function startChild(directory, profileId, hang = false) {
  const source = `
    import { createStore } from ${JSON.stringify(moduleUrl)};
    const [directory, profileId, mode] = process.argv.slice(1);
    await createStore(directory, mode === 'hang').set(profileId, { token: 'fixture-token-' + profileId });
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', source, directory, profileId, hang ? 'hang' : 'write'], { stdio: 'pipe' });
}

function child(directory, profileId) {
  return new Promise((resolve, reject) => {
    const childProcess = startChild(directory, profileId);
    let stderr = '';
    childProcess.stderr.on('data', (chunk) => { stderr += chunk; });
    childProcess.on('error', reject);
    childProcess.on('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
}

test('independent processes preserve every encrypted profile write', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'credential-lock-'));
  try {
    const ids = Array.from({ length: 8 }, (_, index) => `profile-${index}`);
    await Promise.all(ids.map((id) => child(directory, id)));
    const reader = createStore(directory);
    for (const id of ids) {
      assert.deepEqual({ ...await reader.get(id) }, { token: `fixture-token-${id}` });
    }
    assert.doesNotMatch(await readFile(path.join(directory, 'auth', 'plugins.json'), 'utf8'), /fixture-token/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

/** Leaves the lock of a process that was killed while it saved a login. */
async function killWriter(directory, whileHeld = async () => {}) {
  const writer = startChild(directory, 'interrupted', true);
  await once(writer.stdout, 'data');
  await whileHeld();
  writer.kill('SIGKILL');
  await once(writer, 'exit');
}

test('a living lock is respected and the lock of a killed writer is taken over', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'credential-crash-'));
  const file = path.join(directory, 'auth', 'plugins.json');
  try {
    const store = createStore(directory);
    await store.set('original', { token: 'fixture-original-token' });
    const original = await readFile(file, 'utf8');
    await killWriter(directory, async () => {
      await assert.rejects(store.set('retry', { token: 'fixture-retry-token' }), /locked by another process/);
    });
    assert.equal(await readFile(file, 'utf8'), original);

    await store.set('recovered', { token: 'fixture-recovered-token' });
    const reopened = createStore(directory);
    assert.deepEqual({ ...await reopened.get('original') }, { token: 'fixture-original-token' });
    assert.deepEqual({ ...await reopened.get('recovered') }, { token: 'fixture-recovered-token' });
    assert.deepEqual({ ...await reopened.get('interrupted') }, {});
    assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-.*token/);
    assert.deepEqual(await readdir(path.dirname(file)), ['plugins.json']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the dead lock of an earlier version is taken over', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'credential-legacy-'));
  const lock = path.join(directory, 'auth', 'plugins.json.lock');
  try {
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid }));
    const store = createStore(directory);
    await store.set('recovered', { token: 'fixture-recovered-token' });
    assert.deepEqual({ ...await store.get('recovered') }, { token: 'fixture-recovered-token' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('processes that find a dead lock together never hold it together', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'credential-takeover-'));
  try {
    for (let round = 0; round < 5; round += 1) {
      const ids = Array.from({ length: 6 }, (_, index) => `profile-${round}-${index}`);
      let writes = [];
      await killWriter(directory, async () => {
        writes = ids.map((id) => child(directory, id));
        // From "not started yet" to "already in line" when the holder dies.
        await setTimeout(round * 100);
      });
      // Two holders would read the same file, and one login would be lost.
      await Promise.all(writes);
      const reader = createStore(directory);
      for (const id of ids) assert.deepEqual({ ...await reader.get(id) }, { token: `fixture-token-${id}` });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
