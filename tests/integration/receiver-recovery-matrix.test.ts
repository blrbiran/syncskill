import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

/**
 * Orca #644 round eleven (master spec 2026-12-07 §13.5, S11-8): the receiver's recovery matrix. The review asked for the
 * stages a disconnect can land in -- between the two renames of a swap, after a batch promote, after the manifest
 * publication, and around a stale backup that a later publication superseded. There is no resume in this receiver: a
 * failed push is retried as a fresh publication, and every criterion below proves that a retry or a resumed operator run
 * can never overwrite a later publication. Nothing here touches a live daemon or a real remote: the receiver is copied
 * into a temp root and run directly.
 */
const ROOT = join(import.meta.dirname, '../..');
const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function receiverRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'syncskill-matrix-'));
  tempDirs.push(root);
  await writeFile(join(root, 'sync_receiver.mjs'), await readFile(join(ROOT, 'src/receiver/sync_receiver.mjs')));
  await mkdir(join(root, 'skills'), { recursive: true });
  return root;
}

function receiverEnv(root: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: root, SYNCSKILL_ROOT: root };
}

function receiver(root: string, command: string, args: string[] = [], input?: string, preload?: string) {
  const result = spawnSync(process.execPath, [
    ...(preload ? ['--require', preload] : []), join(root, 'sync_receiver.mjs'), command, ...args
  ], {
    input,
    env: receiverEnv(root),
    encoding: 'utf8',
    timeout: 5_000
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
}

async function writeSkill(root: string, name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, 'skills', name);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

async function writeManifest(root: string, server: string): Promise<void> {
  const r = receiver(root, 'write-manifest', [], JSON.stringify({ version: 1, server, updated_at: '2026-12-10T00:00:00.000Z', skills: {} }));
  expect(r.status, r.stderr).toBe(0);
}

describe('receiver finish-push publication (#636)', () => {
  const manifest = { version: 1, server: '新😀', skills: { next: { remote_hash: 'h' } } };
  const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`;
  const payload = (config: string) => JSON.stringify({
    manifest: JSON.stringify(manifest), receiver_config: config, preserve_remote_skills: false
  });

  async function preload(root: string, source: string): Promise<string> {
    const path = join(root, 'preload.cjs');
    await writeFile(path, source);
    return path;
  }

  it('keeps the old config and links at a failed rename, then publishes the new config and links on retry', async () => {
    const root = await receiverRoot();
    const config = join(root, 'receiver_config.json');
    const oldSkill = await writeSkill(root, 'old', { 'SKILL.md': 'old\n' });
    const nextSkill = await writeSkill(root, 'next', { 'SKILL.md': 'next\n' });
    const agents = { claude: join(root, 'agent') };
    const oldLink = join(agents.claude, 'old');
    const nextLink = join(agents.claude, 'next');
    const oldConfig = JSON.stringify({ remote_agents: agents, links: { old: ['claude'] } });
    const newConfig = JSON.stringify({ remote_agents: agents, links: { next: ['claude'] } });
    const oldManifest = { ...manifest, server: 'old', skills: { old: { remote_hash: 'h' } } };
    await writeFile(config, oldConfig);
    await chmod(config, 0o664);
    await writeFile(join(root, 'manifest.json'), `${JSON.stringify(oldManifest, null, 2)}\n`);
    const before = receiver(root, 'apply-links-only');
    expect(before.status, before.stderr).toBe(0);
    expect(await readlink(oldLink)).toBe(oldSkill);

    const unrelated = 'receiver_config.json.tmp-other-writer';
    await writeFile(join(root, unrelated), 'other publication');
    const fault = await preload(root, `
      const fs = require('node:fs/promises');
      const { dirname, basename, join } = require('node:path');
      const root = process.env.SYNCSKILL_ROOT;
      const target = join(root, 'receiver_config.json');
      const open = fs.open;
      const rename = fs.rename;
      let stagedHandle;
      fs.open = async (path, ...args) => {
        const handle = await open(path, ...args);
        if (path.startsWith(target + '.')) stagedHandle = handle;
        return handle;
      };
      fs.rename = async (from, to) => {
        if (to !== target) return rename(from, to);
        const snapshot = {
          stagedName: basename(from), stagedDir: dirname(from), closed: stagedHandle?.fd === -1,
          staged: await fs.readFile(from, 'utf8'), live: await fs.readFile(to, 'utf8'),
          manifest: await fs.readFile(join(root, 'manifest.json'), 'utf8')
        };
        await fs.writeFile(join(root, 'rename-snapshot.json'), JSON.stringify(snapshot));
        throw new Error('injected config rename failure');
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const stagedNames = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = receiver(root, 'finish-push', [], payload(newConfig), fault);
      expect(failed.stdout, 'a config failure must not send an ACK').toBe('');
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('injected config rename failure');
      const snapshot = JSON.parse(await readFile(join(root, 'rename-snapshot.json'), 'utf8'));
      expect(snapshot).toMatchObject({ stagedDir: root, closed: true, staged: newConfig, live: oldConfig, manifest: manifestBytes });
      stagedNames.push(snapshot.stagedName);
      expect(await readdir(root)).not.toContain(snapshot.stagedName);
      expect(await readFile(join(root, unrelated), 'utf8')).toBe('other publication');
      expect(await readFile(config, 'utf8')).toBe(oldConfig);
      expect(await readFile(join(root, 'manifest.json'), 'utf8')).toBe(manifestBytes);
      expect(await readlink(oldLink)).toBe(oldSkill);
      await expect(lstat(nextLink)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(new Set(stagedNames).size).toBe(2);

    const retried = receiver(root, 'finish-push', [], payload(newConfig));
    expect(retried.status, retried.stderr).toBe(0);
    expect(retried.json()).toEqual({ links_applied: true });
    expect(await readFile(config, 'utf8')).toBe(newConfig);
    expect((await lstat(config)).mode & 0o777).toBe(0o664);
    await expect(lstat(oldLink)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readlink(nextLink)).toBe(nextSkill);
  });

  it('does not follow or replace a symlink at the config target', async () => {
    const root = await receiverRoot();
    const config = join(root, 'receiver_config.json');
    const other = join(root, 'other.json');
    await writeFile(other, '{}\n');
    await symlink(other, config);
    const result = receiver(root, 'finish-push', [], payload('{"remote_agents":{}}\n'));
    expect(await readFile(other, 'utf8')).toBe('{}\n');
    expect(await readlink(config)).toBe(other);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  });

  it('keeps a staging sibling that this invocation did not create', async () => {
    const root = await receiverRoot();
    const config = join(root, 'receiver_config.json');
    await writeFile(config, '{}\n');
    const fault = await preload(root, `
      const fs = require('node:fs/promises');
      const { dirname, join } = require('node:path');
      const root = process.env.SYNCSKILL_ROOT;
      const open = fs.open;
      fs.open = async (path, ...args) => {
        if (dirname(path) === root && path.startsWith(join(root, 'receiver_config.json.'))) {
          await fs.writeFile(path, 'other writer', { flag: 'wx' });
          await fs.writeFile(join(root, 'collision-path'), path);
        }
        return open(path, ...args);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const result = receiver(root, 'finish-push', [], payload('{"remote_agents":{}}\n'), fault);
    expect(result.stdout).toBe('');
    expect(result.status).toBe(1);
    const collision = await readFile(join(root, 'collision-path'), 'utf8');
    expect(await readFile(collision, 'utf8')).toBe('other writer');
    expect(await readFile(config, 'utf8')).toBe('{}\n');
  });

  it('reassembles UTF-8 split across actual stdin reads', async () => {
    const root = await receiverRoot();
    const barrier = await preload(root, `
      const iterate = process.stdin[Symbol.asyncIterator].bind(process.stdin);
      process.stdin[Symbol.asyncIterator] = async function* () {
        let first = true;
        for await (const chunk of { [Symbol.asyncIterator]: iterate }) {
          yield chunk;
          if (first) {
            first = false;
            process.stderr.write('first stdin chunk consumed\\n');
          }
        }
      };
    `);
    const config = '{"remote_agents":{},"label":"好😀"}\n';
    const bytes = Buffer.from(payload(config));
    const split = bytes.lastIndexOf(Buffer.from('😀')) + 2;
    const child = spawn(process.execPath, ['--require', barrier, join(root, 'sync_receiver.mjs'), 'finish-push'], {
      env: receiverEnv(root), stdio: ['pipe', 'pipe', 'pipe'], timeout: 4_000
    });
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => {
      stderr += data;
      if (!child.stdin.writableEnded && stderr.includes('first stdin chunk consumed\n')) {
        child.stdin.end(bytes.subarray(split));
      }
    });
    child.stdin.write(bytes.subarray(0, split));
    const [status] = await once(child, 'close');
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ links_applied: true });
    expect(await readFile(join(root, 'receiver_config.json'), 'utf8')).toBe(config);
    expect(await readFile(join(root, 'manifest.json'), 'utf8')).toBe(manifestBytes);
  });

  it('publishes a new config with mode 0600', async () => {
    const root = await receiverRoot();
    const permissiveUmask = await preload(root, 'process.umask(0);');
    const result = receiver(root, 'finish-push', [], payload('{}\n'), permissiveUmask);
    expect(result.status, result.stderr).toBe(0);
    expect((await lstat(join(root, 'receiver_config.json'))).mode & 0o777).toBe(0o600);
  });
});

describe('receiver recovery matrix (#644 S11-8)', () => {
  it('a crash between the two renames leaves the backup; recover-backup restores it once and then refuses', async () => {
    const root = await receiverRoot();
    // The state swapSkillDirectory leaves when it dies after live -> backup and before prepared -> live.
    const backup = join(root, 'skills', '.demo.backup-1-2-abcdef');
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, 'SKILL.md'), 'old but only copy\n');

    const dry = receiver(root, 'recover-backup');
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.json()).toMatchObject({ applied: false, recovered: [{ skill: 'demo' }] });
    expect(existsSync(join(root, 'skills', 'demo'))).toBe(false);

    const applied = receiver(root, 'recover-backup', ['--apply']);
    expect(applied.status, applied.stderr).toBe(0);
    expect(await readFile(join(root, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('old but only copy\n');
    expect(existsSync(backup)).toBe(false);

    // Idempotent: a second resume has nothing left to move.
    const again = receiver(root, 'recover-backup', ['--apply']);
    expect(again.json()).toMatchObject({ recovered: [], skipped: [] });
    // A backup that appears after the live tree exists is refused: the live tree is the later publication.
    const late = join(root, 'skills', '.demo.backup-9-9-cccccc');
    await mkdir(late, { recursive: true });
    await writeFile(join(late, 'SKILL.md'), 'late\n');
    const refused = receiver(root, 'recover-backup', ['--apply']);
    expect(refused.json()).toMatchObject({ recovered: [], skipped: [{ skill: 'demo', reason: 'live-present' }] });
    expect(await readFile(join(root, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe('old but only copy\n');
  });

  it('a stale backup never replaces a later publication', async () => {
    const root = await receiverRoot();
    const live = await writeSkill(root, 'demo', { 'SKILL.md': 'published later\n' });
    const stale = join(root, 'skills', '.demo.backup-1-2-abcdef');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'SKILL.md'), 'stale\n');

    const r = receiver(root, 'recover-backup', ['--apply']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.json()).toMatchObject({ recovered: [], skipped: [{ skill: 'demo', reason: 'live-present' }] });
    // mutation: prefer the backup over a live tree -> this reads "stale", red
    expect(await readFile(join(live, 'SKILL.md'), 'utf8')).toBe('published later\n');
    expect(await readFile(join(stale, 'SKILL.md'), 'utf8')).toBe('stale\n');
  });

  it('two backups for one skill are ambiguous and neither is moved', async () => {
    const root = await receiverRoot();
    for (const id of ['1-2-aaaaaa', '3-4-bbbbbb']) {
      const dir = join(root, 'skills', `.demo.backup-${id}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `${id}\n`);
    }
    const r = receiver(root, 'recover-backup', ['--apply']);
    expect(r.json()).toMatchObject({ recovered: [], skipped: [{ skill: 'demo', reason: 'ambiguous' }] });
    expect(existsSync(join(root, 'skills', 'demo'))).toBe(false);
    expect(existsSync(join(root, 'skills', '.demo.backup-1-2-aaaaaa'))).toBe(true);
    expect(existsSync(join(root, 'skills', '.demo.backup-3-4-bbbbbb'))).toBe(true);
  });

  it('a disconnect after a batch promote keeps the promoted trees and removes the batch root', async () => {
    const root = await receiverRoot();
    await writeManifest(root, 'remote');
    const batch = join(root, 'skills', '..batch.staging-test');
    await mkdir(join(batch, 'one'), { recursive: true });
    await mkdir(join(batch, 'two'), { recursive: true });
    await writeFile(join(batch, 'one', 'SKILL.md'), 'one\n');
    await writeFile(join(batch, 'two', 'SKILL.md'), 'two\n');

    const r = receiver(root, 'promote-skills', [batch], JSON.stringify(['one', 'two']));
    expect(r.status, r.stderr).toBe(0);
    expect(r.json()).toEqual({ promoted: ['one', 'two'], failed: [] });
    expect(await readFile(join(root, 'skills', 'one', 'SKILL.md'), 'utf8')).toBe('one\n');
    expect(await readFile(join(root, 'skills', 'two', 'SKILL.md'), 'utf8')).toBe('two\n');
    expect(existsSync(batch)).toBe(false);
    // A resumed operator run has nothing to recover: the publication is complete.
    expect(receiver(root, 'recover-backup', ['--apply']).json()).toMatchObject({ recovered: [], skipped: [] });
  });

  it('a batch promote reports a missing staged skill without touching the others', async () => {
    const root = await receiverRoot();
    const batch = join(root, 'skills', '..batch.staging-partial');
    await mkdir(join(batch, 'one'), { recursive: true });
    await writeFile(join(batch, 'one', 'SKILL.md'), 'one\n');
    const r = receiver(root, 'promote-skills', [batch], JSON.stringify(['one', 'missing']));
    expect(r.status, r.stderr).toBe(0);
    expect(r.json()).toMatchObject({ promoted: ['one'], failed: [{ skill: 'missing' }] });
    expect(existsSync(join(root, 'skills', 'one'))).toBe(true);
    expect(existsSync(batch)).toBe(false);
  });

  it('a disconnect after the manifest publication leaves the previous manifest in .bak', async () => {
    const root = await receiverRoot();
    await writeManifest(root, 'first');
    const before = await readFile(join(root, 'manifest.json'), 'utf8');
    await writeManifest(root, 'second');
    // mutation: write the manifest in place -> a crash truncates it and .bak holds nothing, red
    expect(JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))).toMatchObject({ server: 'second' });
    expect(await readFile(join(root, 'manifest.json.bak'), 'utf8')).toBe(before);
  });

  it('remove-staging refuses a live skill and prune-staging never lists live trees', async () => {
    const root = await receiverRoot();
    await writeSkill(root, 'demo', { 'SKILL.md': 'live\n' });
    const live = join(root, 'skills', 'demo');
    const refused = receiver(root, 'remove-staging', [live]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('Refusing to remove a non-staging path');
    expect(await readFile(join(live, 'SKILL.md'), 'utf8')).toBe('live\n');

    const dry = receiver(root, 'prune-staging');
    expect(dry.status, dry.stderr).toBe(0);
    const listed = JSON.stringify(dry.json());
    expect(listed).not.toContain('"demo"');
  });

  it('scan-skills lists live skills only, never a staging, batch or backup sibling', async () => {
    const root = await receiverRoot();
    await writeManifest(root, 'remote');
    await writeSkill(root, 'demo', { 'SKILL.md': 'live\n' });
    await mkdir(join(root, 'skills', '.demo.staging-1'), { recursive: true });
    await mkdir(join(root, 'skills', '.demo.backup-1'), { recursive: true });
    await mkdir(join(root, 'skills', '..batch.staging-1', 'ghost'), { recursive: true });
    const r = receiver(root, 'scan-skills');
    expect(r.status, r.stderr).toBe(0);
    expect(Object.keys(r.json().remote_hashes)).toEqual(['demo']);
  });
});