import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface PackageJson {
  private?: boolean;
  description?: string;
  bin?: Record<string, string>;
  scripts?: Record<string, string>;
  files?: string[];
  devDependencies?: Record<string, string>;
}

describe('package metadata', () => {
  it('exposes a public-facing description, bin, and tiered scripts', async () => {
    const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8')) as PackageJson;

    expect(packageJson.private).not.toBe(true);
    expect(packageJson.description).toBe('Multi-device AI Agent Skill sync tool');
    expect(packageJson.bin?.syncskill).toBe('dist/index.js');
    // The build config only checks src/, so a test fixture of a shape production can never hand over (a config missing
    // a required field, an option the callee silently drops) compiled away unseen; npm test typechecks tests/ first.
    expect(packageJson.scripts?.typecheck).toBe('tsc -p tsconfig.json --noEmit');
    expect(packageJson.scripts?.test).toBe('npm run typecheck && vitest run tests/unit tests/integration');
    expect(packageJson.scripts?.['test:unit']).toBe('vitest run tests/unit');
    expect(packageJson.scripts?.['test:integration']).toBe('vitest run tests/integration');
    expect(packageJson.scripts?.['test:e2e']).toBe("vitest run tests/end2end/cases --exclude '**/network/**'");
    expect(packageJson.scripts?.['test:watch']).toBe('vitest');
  });

  it('has shx in devDependencies for cross-platform build', async () => {
    const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8')) as PackageJson;
    expect(packageJson.devDependencies?.shx).toBeDefined();
  });

  it('has files field including dist and skills', async () => {
    const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8')) as PackageJson;
    expect(packageJson.files).toContain('dist');
    expect(packageJson.files).toContain('skills');
  });

  it('copies skills in build script', async () => {
    const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8')) as PackageJson;
    expect(packageJson.scripts?.build).toContain('shx cp -r skills dist/');
  });
});

// Issue #624: README tells users to `npm install`, so package-lock.json must satisfy package.json or `npm ci` fails.
type DependencyMap = Record<string, string>;

function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

// package.json only uses caret ranges; any other form fails here so the check is never silently skipped.
function satisfiesCaret(version: string, range: string): boolean {
  if (!range.startsWith('^')) return false;
  const want = parseVersion(range.slice(1));
  const have = parseVersion(version);
  if (!want || !have) return false;
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (compare(have, want) < 0) return false;
  if (want[0] > 0) return have[0] === want[0];
  if (want[1] > 0) return have[0] === 0 && have[1] === want[1];
  return have[0] === 0 && have[1] === 0 && have[2] === want[2];
}

describe('package-lock.json', () => {
  it('declares the same dependencies as package.json and locks versions inside their ranges', async () => {
    const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8')) as {
      dependencies?: DependencyMap;
      devDependencies?: DependencyMap;
    };
    const lock = JSON.parse(await readFile(join(rootDir, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; dependencies?: DependencyMap; devDependencies?: DependencyMap }>;
    };
    const root = lock.packages[''];

    expect(root.dependencies ?? {}).toEqual(packageJson.dependencies ?? {});
    expect(root.devDependencies ?? {}).toEqual(packageJson.devDependencies ?? {});

    const outOfRange: string[] = [];
    for (const [name, range] of Object.entries({ ...packageJson.dependencies, ...packageJson.devDependencies })) {
      const locked = lock.packages[`node_modules/${name}`]?.version ?? '(missing)';
      if (!satisfiesCaret(locked, range)) outOfRange.push(`${name}@${locked} !~ ${range}`);
    }
    expect(outOfRange).toEqual([]);
  });

  it('range check rejects versions outside a caret range', () => {
    expect(satisfiesCaret('11.2.1', '^11.2.1')).toBe(true);
    expect(satisfiesCaret('11.9.0', '^11.2.1')).toBe(true);
    expect(satisfiesCaret('11.1.9', '^11.2.1')).toBe(false);
    expect(satisfiesCaret('12.0.0', '^11.2.1')).toBe(false);
    expect(satisfiesCaret('0.4.3', '^0.4.0')).toBe(true);
    expect(satisfiesCaret('0.5.0', '^0.4.0')).toBe(false);
    expect(satisfiesCaret('1.0.0', '~1.0.0')).toBe(false);
  });
});
