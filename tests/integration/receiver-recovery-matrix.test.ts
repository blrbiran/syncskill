import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

function receiver(root: string, command: string, args: string[] = [], input?: string) {
  const result = spawnSync(process.execPath, [join(root, 'sync_receiver.mjs'), command, ...args], {
    input,
    env: { ...process.env, SYNCSKILL_ROOT: root },
    encoding: 'utf8'
  });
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