import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import config from '../../vitest.config.js';
import { BUILD_STAMP, buildInputsDigest, distIsCurrent, writeBuildStamp } from '../setup/build-dist.js';

// Issue #614: the integration tests run `dist/index.js`, so a source change without `npm run build` tested the previous
// build -- the tester saw four #586 criteria red on a fixed tree, and a guard removed from src/ left every integration
// test green. The test run's global setup now rebuilds dist/ whenever it was not built from the current inputs.
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), 'ss-build-'));
  roots.push(root);
  mkdirSync(join(root, 'src', 'config'), { recursive: true });
  mkdirSync(join(root, 'skills'));
  writeFileSync(join(root, 'src', 'index.ts'), 'export {};\n');
  writeFileSync(join(root, 'src', 'config', 'config.ts'), 'export const guard = true;\n');
  writeFileSync(join(root, 'package.json'), '{}\n');
  writeFileSync(join(root, 'tsconfig.build.json'), '{}\n');
  return root;
}

describe('the test run builds dist/ from the current sources (#614)', () => {
  it('every vitest run goes through the build setup', () => {
    // mutation: drop the globalSetup -> integration tests run whatever dist/ is on disk, red
    expect(config.test?.globalSetup).toContain('./tests/setup/build-dist.ts');
  });

  it('a dist with no stamp, or one from other sources, is not current; a stamp over these sources is', () => {
    const root = checkout();
    expect(distIsCurrent(root)).toBe(false);
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'index.js'), 'built');
    expect(distIsCurrent(root)).toBe(false);
    writeBuildStamp(root);
    expect(readFileSync(join(root, 'dist', BUILD_STAMP), 'utf8')).toContain(buildInputsDigest(root));
    expect(distIsCurrent(root)).toBe(true);
    // The tester's false green: a guard edited in src/ with dist/ untouched.
    writeFileSync(join(root, 'src', 'config', 'config.ts'), 'export const guard = false;\n');
    // mutation: digest only src/index.ts -> still current, red
    expect(distIsCurrent(root)).toBe(false);
  });

  it('a missing dist/index.js is not current even with a matching stamp', () => {
    const root = checkout();
    mkdirSync(join(root, 'dist'));
    writeBuildStamp(root);
    expect(distIsCurrent(root)).toBe(false);
  });
});
