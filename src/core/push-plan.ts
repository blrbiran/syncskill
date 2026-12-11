import { reconcileManifest } from './conflict.js';
import type { ServerManifest } from './manifest.js';
import type { IncludeState, PushWarning } from './sync_engine.js';

export interface PlanPushInput {
  /** Rows as prepareManifest leaves them (reconciled, with `local_presence`). */
  manifest: ServerManifest;
  sourcesComplete: boolean;
  unreadableSources: string[];
  included: (skill: string) => boolean;
  includeState: IncludeState;
  preserveRemoteSkills: boolean;
  /** The remote's skill names (listed, or from cache in a dry run). */
  remoteSkills: string[];
  /** Remote names that are not a real directory: never absent, never deleted. */
  remoteUnreadable: string[];
  /** Skills that are never a push orphan (pinned to pull). */
  keep: (skill: string) => boolean;
  /** A live remote hash differs from this server's baseline from before conflict policy. */
  preserveObservedEdit: (skill: string) => boolean;
}

export interface PushPlan {
  content: string[];
  deletions: string[];
  skipped: string[];
  warnings: PushWarning[];
}

/**
 * Spec 2026-12-02 §5.4: the one push plan. The dry run renders it and the real run executes it, so they cannot disagree
 * on what is pushed or deleted (#623). Only content that is present is pushed; a deletion needs every source readable.
 */
export function planPush(input: PlanPushInput): PushPlan {
  const manifest = reconcileManifest(input.manifest);
  const warnings: PushWarning[] = [];
  const skipped: string[] = [];
  const presence = (skill: string) => manifest.skills[skill]?.local_presence;

  for (const [skill, state] of Object.entries(manifest.skills)) {
    if (presence(skill) === 'ignored' && state.recorded_hash !== null) {
      skipped.push(skill);
      warnings.push({ code: 'source-ignored-kept', detail: skill });
    }
  }

  const unverifiable = new Set(input.remoteUnreadable);
  const content = Object.entries(manifest.skills)
    .filter(([skill, state]) => state.direction === 'push' && state.local_hash !== null && input.included(skill))
    .map(([skill]) => skill)
    .filter((skill) => {
      // I6: a remote entry that is not a real directory is not replaced either; promote would remove what is there.
      if (!unverifiable.has(skill)) return true;
      skipped.push(skill);
      warnings.push({ code: 'remote-unverifiable', detail: skill });
      return false;
    })
    .sort();

  let deletions: string[] = [];
  if (!input.sourcesComplete) {
    // R4: while any source is unreadable, absence is not proven for any skill on this machine.
    warnings.push({
      code: 'local-presence-unverifiable',
      detail: `source(s) ${input.unreadableSources.join(', ')} could not be read; nothing is deleted from this server on this run`
    });
  } else if (!input.preserveRemoteSkills) {
    deletions = orphansForCleanup(
      input.remoteSkills.filter((skill) => !unverifiable.has(skill)),
      manifest,
      input.included,
      input.includeState,
      warnings,
      (skill) => input.keep(skill) || presence(skill) === 'ignored'
    ).filter((skill) => {
      if (!input.preserveObservedEdit(skill)) return true;
      warnings.push({ code: 'remote-changed-kept', detail: skill });
      return false;
    });
  }

  return { content, deletions: [...new Set(deletions)].sort(), skipped: skipped.sort(), warnings };
}

/** Tester #449: the remote skills a push would remove -- ONE computation for the dry run and the real cleanup. */
function orphansForCleanup(remoteSkills: string[], manifest: ServerManifest, included: (skill: string) => boolean, includeState: IncludeState, warnings: PushWarning[] = [], keep: (skill: string) => boolean = () => false): string[] {
  // Tester #480: `unset` means "no subset was ever named", so it authorises nothing remotely -- it must not read as
  // "delete everything", which was the legacy behaviour and destroyed a remote that never had a local counterpart.
  if (includeState.kind === 'empty' || includeState.kind === 'unset') return [];
  const localSkillSet = new Set(
    Object.keys(manifest.skills).filter((skill) => manifest.skills[skill]?.local_hash !== null && included(skill))
  );
  return remoteSkills.filter((skill) => {
    // Tester #490: a skill this server pulls is not a push orphan -- removing it would destroy the only copy.
    if (keep(skill)) return false;
    if (localSkillSet.has(skill)) return false;
    // Tester #472: a skill the include list names that this machine has no content for is deleted only when the manifest recorded it as
    // synced (a local deletion to carry); on a fresh machine or a wrong --sync-dir it is kept and named.
    if (includeState.kind === 'list' && included(skill) && !manifest.skills[skill]?.recorded_hash) {
      if (!warnings.some((w) => w.code === 'included-not-local' && w.detail === skill)) warnings.push({ code: 'included-not-local', detail: skill });
      return false;
    }
    return true;
  });
}
