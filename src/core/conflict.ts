import {
  type ManifestDirection,
  type ManifestSkillState,
  type ManifestStatus,
  type ServerManifest
} from './manifest.js';
import type { ManagedSkillFinding } from './local-skills.js';

export interface SkillDeltaClassification {
  direction: ManifestDirection;
  status: ManifestStatus;
}

export interface StatusRow {
  skill: string;
  server: string;
  direction: ManifestDirection;
  status: ManifestStatus | 'local-unverifiable';
  local_hash: string | null;
  remote_hash: string | null;
  recorded_hash: string | null;
  local_finding?: ManagedSkillFinding;
}

export function classifySkillDelta(
  localHash: string | null,
  remoteHash: string | null,
  recordedHash: string | null
): SkillDeltaClassification {
  if (localHash === remoteHash) {
    return { direction: 'skip', status: 'in-sync' };
  }

  if (recordedHash === null) {
    if (localHash !== null && remoteHash === null) {
      return { direction: 'push', status: 'new' };
    }

    if (localHash === null && remoteHash !== null) {
      return { direction: 'pull', status: 'new' };
    }
  }

  if (localHash !== recordedHash && remoteHash === recordedHash) {
    return { direction: 'push', status: 'local-changed' };
  }

  if (remoteHash !== recordedHash && localHash === recordedHash) {
    return { direction: 'pull', status: 'remote-changed' };
  }

  if (localHash !== remoteHash) {
    return { direction: 'conflict', status: 'conflict' };
  }

  return { direction: 'skip', status: 'in-sync' };
}

/**
 * Spec 2026-12-02 §5.2: a recorded skill with no local content is `missing-local`, never `classify(null, X, X)` =
 * "local-changed". A remote that moved after the baseline keeps it a conflict; a name a source ignores is not missing.
 */
function isMissingLocal(state: ManifestSkillState): boolean {
  return state.local_hash === null
    && state.recorded_hash !== null
    && (state.remote_hash === null || state.remote_hash === state.recorded_hash)
    && state.local_presence !== 'ignored';
}

export function reconcileManifest(manifest: ServerManifest): ServerManifest {
  const skills = Object.fromEntries(
    Object.entries(manifest.skills)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([skill, state]) => {
        const forcedConflict = state.forced_conflict === true;
        const classification: SkillDeltaClassification = state.remote_presence === 'unverifiable'
          ? { direction: 'skip', status: 'remote-unverifiable' }
          : state.local_presence === 'unverifiable'
          ? { direction: 'skip', status: 'in-sync' }
          : forcedConflict
          ? { direction: 'conflict', status: 'conflict' }
          : isMissingLocal(state)
            ? { direction: 'skip', status: 'missing-local' }
            : classifySkillDelta(state.local_hash, state.remote_hash, state.recorded_hash);
        const { forced_conflict: _forcedConflict, ...restState } = state;

        return [
          skill,
          ({
            ...restState,
            ...classification,
            ...(forcedConflict ? { forced_conflict: true } : {})
          } satisfies ManifestSkillState)
        ];
      })
  );

  return {
    ...manifest,
    skills
  };
}

export function getStatusRows(manifest: ServerManifest, findings: readonly ManagedSkillFinding[] = []): StatusRow[] {
  const reconciled = reconcileManifest(manifest);
  const rows = new Map<string, StatusRow>(Object.entries(reconciled.skills).map(([skill, state]) => [skill, {
    skill,
    server: reconciled.server,
    direction: state.direction,
    status: state.status !== 'remote-unverifiable' && state.local_presence === 'unverifiable' ? 'local-unverifiable' : state.status,
    local_hash: state.local_hash,
    remote_hash: state.remote_hash,
    recorded_hash: state.recorded_hash
  }]));
  for (const finding of findings) {
    const previous = rows.get(finding.name);
    rows.set(finding.name, {
      skill: finding.name,
      server: manifest.server,
      direction: 'skip',
      status: previous?.status === 'remote-unverifiable' ? previous.status : 'local-unverifiable',
      local_hash: null,
      remote_hash: previous?.remote_hash ?? null,
      recorded_hash: previous?.recorded_hash ?? null,
      local_finding: finding
    });
  }
  return [...rows.values()].sort((left, right) => left.skill.localeCompare(right.skill));
}

export function getDiffRows(manifest: ServerManifest, findings?: readonly ManagedSkillFinding[]): StatusRow[] {
  return getStatusRows(manifest, findings).filter((row) => row.direction !== 'skip' || row.status !== 'in-sync');
}

export function keepLocalRefusal(skill: string, server: string): string {
  return `${skill} has no usable local content to keep. Restore the local copy or run \`syncskill resolve ${skill} --remote\` then \`syncskill pull ${server}\`.`;
}

export function applyResolution(
  manifest: ServerManifest,
  skill: string,
  take: 'local' | 'remote',
  updatedAt: string
): ServerManifest {
  const current = manifest.skills[skill];

  if (!current) {
    throw new Error(`Skill not found: ${skill}`);
  }

  const reconciled = reconcileManifest(manifest);
  const resolvedCurrent = reconciled.skills[skill];

  if (resolvedCurrent.direction !== 'conflict') {
    throw new Error(`Skill is not in conflict: ${skill}`);
  }

  if (take === 'local' && resolvedCurrent.local_hash === null) {
    throw new Error(`E_CONFLICT: ${keepLocalRefusal(skill, manifest.server)}`);
  }

  const nextRecordedHash = take === 'local' ? resolvedCurrent.remote_hash : resolvedCurrent.local_hash;

  return reconcileManifest({
    ...reconciled,
    updated_at: updatedAt,
    skills: {
      ...reconciled.skills,
      [skill]: {
        ...resolvedCurrent,
        recorded_hash: nextRecordedHash,
        forced_conflict: false
      }
    }
  });
}
