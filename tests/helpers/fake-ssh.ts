import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function remoteFilePublishTarget(command: string): string | undefined {
  return / -e '.+' -- ".*\/(sync_receiver\.mjs|receiver_config\.json)" \d+$/.exec(command)?.[1];
}

export const FAKE_SSH_FILE_PUBLISH_PATTERN = `*" -e '"*" -- "*'/sync_receiver.mjs" '*|*" -e '"*" -- "*'/receiver_config.json" '*`;

/**
 * A fake `ssh` for the real transport runtime (no network, no real ssh). It answers the receiver's `manifest` call
 * with $FAKE_SSH_MANIFEST_JSON and `ls` with the lines of $FAKE_SSH_LISTING; anything else succeeds silently.
 * Returns the directory to put first on PATH; the caller owns (and removes) it.
 */
const SCRIPT = `#!/bin/sh
case "$*" in
  ${FAKE_SSH_FILE_PUBLISH_PATTERN}) cat >/dev/null ;;
  *" ls "*) printf '%s\\n' $FAKE_SSH_LISTING ;;
  *" manifest") printf '%s' "$FAKE_SSH_MANIFEST_JSON" ;;
  *" apply-links-only"*|*" finish-push") printf '%s' '{"links_applied":true}' ;;
  *" scan-skills") "__NODE__" -e 'process.stdout.write(require(process.argv[1]).scanSkillsFromManifest(process.env.FAKE_SSH_MANIFEST_JSON))' "__SCAN__" ;;
esac
exit 0
`;

export async function createFakeSshBin(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'syncskill-fakessh-'));
  await writeFile(join(dir, 'ssh'), SCRIPT.replace('__NODE__', process.execPath).replace('__SCAN__', join(dir, 'scan.cjs')), 'utf8');
  await chmod(join(dir, 'ssh'), 0o755);
  await writeFile(join(dir, 'scan.cjs'), `exports.scanSkillsFromManifest = ${scanSkillsFromManifest.toString()};\n`, 'utf8');
  return dir;
}

/**
 * Spec 2026-12-02 §5.3: push/pull/sync read the remote through the receiver's `scan-skills`, not `manifest`. A fake
 * whose remote is described by a manifest answers the scan as if the disk held exactly what that manifest records.
 */
export function scanSkillsFromManifest(manifestJson: string | undefined): string {
  const manifest = manifestJson ? JSON.parse(manifestJson) as { skills?: Record<string, { remote_hash?: unknown }> } : { skills: {} };
  const remote_hashes: Record<string, string> = {};
  for (const [skill, state] of Object.entries(manifest.skills ?? {})) {
    if (typeof state?.remote_hash === 'string') remote_hashes[skill] = state.remote_hash;
  }
  return JSON.stringify({ manifest_version: 1, manifest, remote_hashes, unreadable: [] });
}
