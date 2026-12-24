import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Tester #804: the installed CLI is a link to the main checkout's dist/, and a fix merged into main stayed dead until
// someone built by hand. Fakes only: a stub tsc and a stub build script, in a repository of its own.
const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'githooks');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repository() {
  const parent = mkdtempSync(join(tmpdir(), 'ss-post-merge-'));
  roots.push(parent);
  const root = join(parent, 'repo');
  mkdirSync(join(root, 'src'), { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git(parent, 'init', '-q', '-b', 'main', root);
  cpSync(HOOKS, join(root, 'scripts', 'githooks'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'dist\nnode_modules\n');
  writeFileSync(join(root, 'build.cjs'), `const fs=require('fs');fs.rmSync('dist',{recursive:true,force:true});fs.mkdirSync('dist');
fs.writeFileSync('dist/index.js',fs.readFileSync('src/index.ts'));
fs.writeFileSync('dist/build-info.json',JSON.stringify({commit:require('child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),dirty:false},null,2)+'\\n');`);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'node build.cjs' } }));
  writeFileSync(join(root, 'src', 'index.ts'), 'one\n');
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\n! grep -q broken src/index.ts\n', { mode: 0o755 });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  git(root, 'config', 'core.hooksPath', 'scripts/githooks');
  const change = (path: string, text: string) => {
    git(root, 'switch', '-qc', 'work');
    writeFileSync(join(root, path), text);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'change');
    git(root, 'switch', '-q', 'main');
  };
  const merge = () => {
    const done = spawnSync('git', ['merge', '--ff-only', 'work'], { cwd: root, env, encoding: 'utf8' });
    git(root, 'branch', '-d', 'work');
    return done;
  };
  const built = () => readFileSync(join(root, 'dist', 'index.js'), 'utf8');
  return { root, env, git, change, merge, built };
}

describe.skipIf(process.platform === 'win32')('a merge into main rebuilds the installed CLI (#804)', () => {
  it('builds after a source change, and not again when no build input changed', () => {
    const r = repository();
    r.change('src/index.ts', 'two\n');
    r.merge();
    expect(r.built()).toBe('two\n');
    writeFileSync(join(r.root, 'dist', 'marker'), '');
    r.change('README.md', 'docs\n');
    r.merge();
    expect(existsSync(join(r.root, 'dist', 'marker'))).toBe(true);
  });

  it('a source that does not compile leaves the previous build in place and says so', () => {
    const r = repository();
    r.change('src/index.ts', 'two\n');
    r.merge();
    r.change('src/index.ts', 'broken\n');
    const done = r.merge();
    expect(done.stderr).toContain('the installed CLI still runs the previous build');
    expect(r.built()).toBe('two\n');
  });

  it('does not build on another branch or in a linked worktree', () => {
    const r = repository();
    r.change('src/index.ts', 'two\n');
    r.git(r.root, 'switch', '-qc', 'other');
    r.git(r.root, 'merge', '-q', '--ff-only', 'work');
    expect(existsSync(join(r.root, 'dist'))).toBe(false);
    const linked = join(r.root, '..', 'linked');
    r.git(r.root, 'worktree', 'add', '-q', linked, 'main');
    symlinkSync(join(r.root, 'node_modules'), join(linked, 'node_modules')); // it could build, so only the guard stops it
    r.git(linked, 'merge', '-q', '--ff-only', 'work');
    expect(existsSync(join(linked, 'dist'))).toBe(false);
  });
});
