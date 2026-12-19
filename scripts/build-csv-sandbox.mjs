import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const runtime = 'node_modules/pyodide';
const output = 'dist/csv-sandbox';
const cache = 'node_modules/.cache/opendetective-pyodide';
const { version } = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8'));
const lock = JSON.parse(await readFile(join(runtime, 'pyodide-lock.json'), 'utf8'));
const packages = new Set();
function include(name) {
  if (packages.has(name)) return;
  const entry = lock.packages[name];
  if (!entry) throw new Error(`Missing Pyodide package ${name}`);
  packages.add(name);
  entry.depends.forEach(include);
}
include('pandas');
await mkdir(output, { recursive: true });
await mkdir(cache, { recursive: true });
const files = ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
await Promise.all(files.map(file => copyFile(join(runtime, file), join(output, file))));
await Promise.all([...packages].map(async name => {
  const { file_name: file, sha256 } = lock.packages[name];
  const cached = join(cache, file);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  let bytes = await readFile(cached).catch(() => undefined);
  if (!bytes || digest(bytes) !== sha256) {
    const response = await fetch(`https://cdn.jsdelivr.net/pyodide/v${version}/full/${file}`);
    if (!response.ok) throw new Error(`Cannot download ${file}: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (digest(bytes) !== sha256) throw new Error(`Pyodide package checksum mismatch: ${file}`);
    await writeFile(cached, bytes);
  }
  await writeFile(join(output, file), bytes);
}));
for (const file of await readdir('desktop/csv-runtime')) {
  await copyFile(join('desktop/csv-runtime', file), join(output, file));
  files.push(file);
}
files.push(...[...packages].map(name => lock.packages[name].file_name));
await writeFile(join(output, 'manifest.json'), JSON.stringify(files));
