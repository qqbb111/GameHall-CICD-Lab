import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseMetadata, validateReleaseTree, validateWebBuild } from './package-ecs.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'gamehall-ecs-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('rejects a Pages build and a root build whose asset is missing', async (t) => {
  const directory = await fixture(t);
  const index = path.join(directory, 'index.html');
  await writeFile(index, '<title>GameHall</title><script src="/GameHall-CICD-Lab/assets/app.js"></script>');
  await assert.rejects(validateWebBuild(directory), /Pages build/);
  await writeFile(index, '<title>GameHall</title><script src="/assets/app.js"></script>');
  await assert.rejects(validateWebBuild(directory), /ENOENT/);
  await mkdir(path.join(directory, 'assets'));
  await writeFile(path.join(directory, 'assets/app.js'), 'export {};');
  await validateWebBuild(directory);
});

test('allows the public release environment but rejects private configuration', async (t) => {
  const directory = await fixture(t);
  await writeFile(path.join(directory, 'release.env'), 'GAMEHALL_LAB_REVISION=ecs-v1\n');
  await validateReleaseTree(directory);
  await writeFile(path.join(directory, '.env.production'), 'SECRET=must-not-ship');
  await assert.rejects(validateReleaseTree(directory), /Private or persistent data/);
});

test('rejects an escaping dependency symlink', async (t) => {
  const directory = await fixture(t);
  const release = path.join(directory, 'release');
  const outside = path.join(directory, 'outside');
  await mkdir(release);
  await mkdir(outside);
  if (process.platform === 'win32') {
    // Junction creation does not require Windows Developer Mode. Its absolute
    // target must also be rejected: it cannot be moved to the Linux server.
    await symlink(outside, path.join(release, 'dependency'), 'junction');
    await assert.rejects(validateReleaseTree(release), /Non-portable absolute symlink/);
  } else {
    await symlink('../outside', path.join(release, 'dependency'));
    await assert.rejects(validateReleaseTree(release), /symlink escapes/);
  }
});

test('rejects values that could inject commands into release.env', () => {
  const config = { revision: 'ecs-v1', simulateHealthFailure: false };
  const commit = 'a'.repeat(40);
  assert.throws(() => releaseMetadata({ ...config, revision: 'ecs-v1\nOTHER=value' }, commit), /Invalid ECS revision/);
  assert.throws(() => releaseMetadata(config, commit, '123; command'), /Invalid ECS run ID/);
  assert.throws(() => releaseMetadata({ ...config, simulateHealthFailure: 'false' }, commit), /must be boolean/);
  assert.deepEqual(releaseMetadata(config, commit, '123'), { ...config, commit, run: '123' });
});
