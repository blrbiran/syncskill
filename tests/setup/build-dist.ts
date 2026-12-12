import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Issue #614: the integration tests run the compiled CLI (`dist/index.js`). Without a build after a source change they
 * tested the previous build: fixed behaviour read as broken, and a guard removed from src/ left them green. This global
 * setup rebuilds dist/ whenever its stamp does not match the build's inputs, so every `vitest run` (npm test or npx)
 * tests the current sources. The comparison is by content, not mtime (a checkout resets mtimes).
 */
export const BUILD_STAMP = '.cache/syncskill-build/.build-inputs.json';
const INPUT_DIRS = ['src', 'skills'];
const INPUT_FILES = ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'scripts/write-build-info.mjs'];

function filesUnder(root: string, dir: string): string[] {
  const base = join(root, dir);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true, recursive: true })
    .filter((item) => item.isFile())
    .map((item) => relative(root, join(item.parentPath, item.name)));
}

/** sha256 over every build input's path and bytes. */
export function buildInputsDigest(root: string): string {
  const files = [...INPUT_DIRS.flatMap((dir) => filesUnder(root, dir)), ...INPUT_FILES.filter((file) => existsSync(join(root, file)))].sort();
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function buildIdentityDigest(root: string): string {
  return createHash('sha256').update(readFileSync(join(root, 'dist', 'build-info.json'))).digest('hex');
}

export function distIsCurrent(root: string): boolean {
  if (!existsSync(join(root, 'dist', 'index.js'))) return false;
  try {
    const stamp = JSON.parse(readFileSync(join(root, BUILD_STAMP), 'utf8')) as { digest?: unknown; identity?: unknown };
    return stamp.digest === buildInputsDigest(root) && stamp.identity === buildIdentityDigest(root);
  } catch {
    return false;
  }
}

export function writeBuildStamp(root: string): void {
  const stamp = join(root, BUILD_STAMP);
  const record = { digest: buildInputsDigest(root), identity: buildIdentityDigest(root) };
  mkdirSync(dirname(stamp), { recursive: true });
  writeFileSync(stamp, `${JSON.stringify(record)}\n`);
}

export default function setup(): void {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  if (distIsCurrent(root)) return;
  const build = spawnSync('npm', ['run', 'build'], { cwd: root, encoding: 'utf8' });
  if (build.status !== 0) {
    throw new Error(`the integration tests run dist/index.js, and npm run build failed in ${root} (exit ${build.status ?? build.signal}):\n${build.stdout}${build.stderr}`);
  }
  writeBuildStamp(root);
}
