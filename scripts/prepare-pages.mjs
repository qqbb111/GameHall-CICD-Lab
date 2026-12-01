import { readFile, writeFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const config = JSON.parse(await readFile(path.join(root, 'ci-lab/pages.json'), 'utf8'));
if (!/^[a-z0-9-]+$/.test(config.revision)) throw new Error('Invalid lab revision');
const dist = path.join(root, 'apps/web/dist');
const index = path.join(dist, 'index.html');
if (config.simulateMissingEntry === true) {
  await rename(index, path.join(dist, 'index.fault.html'));
  console.log('LAB FAULT: removed index.html before the publish gate');
}
const size = (await stat(index)).size;
if (!size) throw new Error('Pages entry must exist and be non-empty');
const html = await readFile(index, 'utf8');
await writeFile(index, html.replace(/<title>[^<]*<\/title>/, '<title>GameHall | ' + config.revision + '</title>'));
const record = {
  revision: config.revision,
  commit: process.env.GITHUB_SHA ?? 'local-check',
  run: process.env.GITHUB_RUN_ID ?? null,
};
await writeFile(path.join(dist, 'deployment.json'), JSON.stringify(record, null, 2) + '\n');
console.log('PAGES ENTRY PASS: index.html is non-empty; revision=' + config.revision);
