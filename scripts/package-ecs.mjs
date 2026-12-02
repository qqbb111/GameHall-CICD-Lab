import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repository, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
  return result.stdout?.trim();
}

async function requireFile(filename) {
  const info = await stat(filename);
  if (!info.isFile() || info.size === 0) throw new Error(`Missing or empty release file: ${filename}`);
}

export function releaseMetadata(config, commit, runId = 'local') {
  if (typeof config.revision !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(config.revision)) throw new Error('Invalid ECS revision');
  if (typeof config.simulateHealthFailure !== 'boolean') throw new Error('simulateHealthFailure must be boolean');
  if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('ECS commit must be a full Git SHA');
  if (typeof runId !== 'string' || !/^(?:[0-9]+|local)$/.test(runId)) throw new Error('Invalid ECS run ID');
  return { revision: config.revision, commit, run: runId, simulateHealthFailure: config.simulateHealthFailure };
}

export async function validateWebBuild(directory) {
  const index = path.join(directory, 'index.html');
  await requireFile(index);
  const html = await readFile(index, 'utf8');
  if (!/<title>[^<]*<\/title>/.test(html)) throw new Error('Web entry must contain a title');
  if (html.includes('/GameHall-CICD-Lab/')) throw new Error('ECS needs a fresh Vite build with --base /, not the Pages build');
  const assets = [...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((match) => match[1]);
  if (assets.length === 0) throw new Error('Web entry has no root-based Vite assets; build with --base /');
  for (const asset of assets) {
    const filename = path.resolve(directory, `.${asset.split(/[?#]/, 1)[0]}`);
    if (!filename.startsWith(path.resolve(directory) + path.sep)) throw new Error('Web asset escapes the build directory');
    await requireFile(filename);
  }
  return html;
}

export async function validateReleaseTree(directory) {
  const root = await realpath(directory);
  async function visit(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const filename = path.join(folder, entry.name);
      if (/^(?:AGENTS\.md|\.git|\.env(?:\..*)?|storage)$/i.test(entry.name)
        || /\.(?:pem|key|p12|pfx|sqlite(?:-shm|-wal)?)$/i.test(entry.name)) {
        throw new Error(`Private or persistent data must not enter the release: ${path.relative(root, filename)}`);
      }
      if (entry.name.endsWith('.node')) throw new Error('Native Node add-ons require a target-compatible packaging strategy');
      if (entry.isSymbolicLink()) {
        const target = await readlink(filename);
        if (path.isAbsolute(target)) throw new Error(`Non-portable absolute symlink: ${filename}`);
        const resolved = await realpath(filename);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error(`Release symlink escapes its directory: ${filename}`);
      } else if (entry.isDirectory()) {
        await visit(filename);
      } else if (!(await lstat(filename)).isFile()) {
        throw new Error(`Unsupported release entry: ${filename}`);
      }
    }
  }
  await visit(root);
}

export async function relocatePnpmSelfLink(server, sourceServer) {
  // Legacy deploy may hoist the selected workspace package as a link back to
  // its original checkout. Repair only that known self-reference; every other
  // external link must still fail the complete release-tree validation.
  const selfLink = path.join(server, 'node_modules/.pnpm/node_modules/@gamehall/server');
  const info = await lstat(selfLink).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return;
  if (!info.isSymbolicLink()) throw new Error('Unexpected pnpm server self-reference: expected a symlink');
  const target = await realpath(selfLink);
  const destination = await realpath(server);
  if (target === destination) return;
  if (target !== await realpath(sourceServer)) throw new Error('Unexpected pnpm server self-reference target');
  await unlink(selfLink);
  await symlink(path.relative(path.dirname(selfLink), destination), selfLink);
}

export async function materializeWorkspacePackages(server, sourceRoot) {
  const destinations = new Map();
  for (const name of ['game-core', 'protocol']) {
    const source = await realpath(path.join(sourceRoot, 'packages', name));
    const destination = path.join(server, 'node_modules/@gamehall', name);
    const info = await lstat(destination);
    if (info.isSymbolicLink()) {
      if (await realpath(destination) !== source) throw new Error(`Unexpected workspace dependency target: @gamehall/${name}`);
      await unlink(destination);
      await mkdir(destination);
      await requireFile(path.join(source, 'dist/index.js'));
      await cp(path.join(source, 'dist'), path.join(destination, 'dist'), { recursive: true });
      const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
      if (manifest.name !== `@gamehall/${name}`) throw new Error('Unexpected workspace package identity');
      const { name: packageName, version, type, license } = manifest;
      await writeFile(path.join(destination, 'package.json'), JSON.stringify({
        name: packageName, version, private: true, type, license,
        main: './dist/index.js', types: './dist/index.d.ts', exports: { '.': './dist/index.js' },
      }, null, 2) + '\n');
    } else if (!info.isDirectory()) {
      throw new Error(`Unexpected workspace dependency entry: @gamehall/${name}`);
    }
    destinations.set(source, await realpath(destination));
  }
  async function relocate(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const filename = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        const destination = destinations.get(await realpath(filename));
        if (destination) {
          await unlink(filename);
          await symlink(path.relative(path.dirname(filename), destination), filename);
        }
      } else if (entry.isDirectory()) {
        await relocate(filename);
      }
    }
  }
  await relocate(path.join(server, 'node_modules'));
}

async function packageEcs() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Build the ECS archive on Linux x64 (the GitHub Ubuntu runner)');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major !== 24 || minor < 15) throw new Error('ECS packaging requires Node >=24.15.0 <25');
  const rootPackage = JSON.parse(await readFile(path.join(repository, 'package.json'), 'utf8'));
  const pnpmVersion = run('pnpm', ['--version'], { encoding: 'utf8', stdio: 'pipe' });
  if (rootPackage.packageManager !== `pnpm@${pnpmVersion}`) throw new Error('Use the pnpm version pinned in package.json');
  const config = JSON.parse(await readFile(path.join(repository, 'ci-lab/ecs.json'), 'utf8'));
  const commit = process.env.GITHUB_SHA ?? run('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: 'pipe' });
  const record = releaseMetadata(config, commit, process.env.GITHUB_RUN_ID ?? 'local');
  const webSource = path.join(repository, 'apps/web/dist');
  const html = await validateWebBuild(webSource);
  await requireFile(path.join(repository, 'apps/server/dist/index.js'));

  const temporary = await mkdtemp(path.join(os.tmpdir(), 'gamehall-ecs-package-'));
  const release = path.join(temporary, 'release');
  const server = path.join(release, 'apps/server');
  const output = path.join(repository, 'dist');
  const archive = path.join(output, 'ecs-release.tar.gz');
  const partialArchive = path.join(output, `ecs-release.${process.pid}.partial.tar.gz`);
  try {
    await mkdir(path.dirname(server), { recursive: true });
    // pnpm 11's legacy deploy supports this non-injected workspace and creates
    // a self-contained production dependency tree from the installed lockfile.
    // It can still request registry metadata on a fresh CI runner, even after
    // a frozen install. Permit those requests while keeping versions frozen.
    const workspaceModulesPath = path.join(repository, 'node_modules/.modules.yaml');
    const workspaceModulesBefore = await readFile(workspaceModulesPath);
    // Legacy deploy also writes its --prod selection into the source workspace
    // status cache. Restore that cache so a later pnpm exec does not reinstall
    // the original workspace with development dependencies removed.
    const workspaceStatePath = path.join(repository, 'node_modules/.pnpm-workspace-state-v1.json');
    const workspaceStateBefore = await readFile(workspaceStatePath).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    try {
      run('pnpm', ['--filter', '@gamehall/server', 'deploy', '--prod', '--legacy', '--frozen-lockfile', '--ignore-scripts', server]);
    } finally {
      if (workspaceStateBefore !== null) await writeFile(workspaceStatePath, workspaceStateBefore);
      else await rm(workspaceStatePath, { force: true });
      if (!workspaceModulesBefore.equals(await readFile(workspaceModulesPath))) {
        throw new Error('ECS deployment changed workspace dependency metadata; restore the full workspace install before building Pages');
      }
    }
    for (const entry of await readdir(server)) {
      if (entry !== 'node_modules') await rm(path.join(server, entry), { recursive: true, force: true });
    }
    await cp(path.join(repository, 'apps/server/dist'), path.join(server, 'dist'), { recursive: true });
    const serverPackage = JSON.parse(await readFile(path.join(repository, 'apps/server/package.json'), 'utf8'));
    await writeFile(path.join(server, 'package.json'), JSON.stringify({
      name: serverPackage.name, version: serverPackage.version, private: true, type: serverPackage.type,
      engines: rootPackage.engines,
    }, null, 2) + '\n');
    // Installation metadata records runner paths and is not needed at runtime.
    for (const name of ['.modules.yaml', '.pnpm-workspace-state-v1.json', '.pnpm/lock.yaml']) {
      await rm(path.join(server, 'node_modules', name), { force: true });
    }
    await relocatePnpmSelfLink(server, path.join(repository, 'apps/server'));
    await materializeWorkspacePackages(server, repository);
    const web = path.join(release, 'apps/web/dist');
    await cp(webSource, web, { recursive: true });
    await writeFile(path.join(web, 'index.html'), html.replace(/<title>[^<]*<\/title>/, `<title>GameHall | ${record.revision}</title>`));
    const metadata = JSON.stringify(record, null, 2) + '\n';
    await writeFile(path.join(web, 'deployment.json'), metadata);
    await writeFile(path.join(release, 'release.json'), metadata);
    await writeFile(path.join(release, 'release.env'), [
      `GAMEHALL_LAB_REVISION=${record.revision}`,
      `GAMEHALL_LAB_COMMIT=${record.commit}`,
      `GAMEHALL_LAB_RUN_ID=${record.run}`,
      `GAMEHALL_LAB_HEALTH_FAILURE=${record.simulateHealthFailure ? '1' : '0'}`,
      '',
    ].join('\n'));
    await validateReleaseTree(release);
    run(process.execPath, ['--check', path.join(server, 'dist/index.js')]);
    // Resolve the external runtime imports without starting a server.
    run(process.execPath, ['--input-type=module', '-e',
      `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(path.join(server, 'package.json'))}); for (const name of ${JSON.stringify(Object.keys(serverPackage.dependencies))}) require.resolve(name);`,
    ]);
    await mkdir(output, { recursive: true });
    run('tar', ['--create', '--gzip', '--file', partialArchive, '--directory', release, '.']);
    await rename(partialArchive, archive);
    const hash = createHash('sha256').update(await readFile(archive)).digest('hex');
    await writeFile(`${archive}.sha256`, `${hash}  ${path.basename(archive)}\n`);
    console.log(`ECS RELEASE: ${record.revision} commit=${record.commit} run=${record.run}`);
    console.log(`Archive: ${path.relative(repository, archive)} SHA256=${hash}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(partialArchive, { force: true });
  }
}

if (import.meta.main) {
  await packageEcs();
}
