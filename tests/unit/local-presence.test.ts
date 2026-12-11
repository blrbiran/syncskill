import { describe, expect, it } from 'vitest';

import type { ManifestSkillState, ServerManifest } from '../../src/core/manifest.js';
import { planPush, type PlanPushInput } from '../../src/core/push-plan.js';

/** Spec 2026-12-02 §5.4: the one push plan. Rows are already reconciled the way prepareManifest leaves them. */
function state(overrides: Partial<ManifestSkillState>): ManifestSkillState {
  return { local_hash: null, remote_hash: null, recorded_hash: null, direction: 'skip', status: 'in-sync', ...overrides };
}

function input(overrides: Partial<PlanPushInput>): PlanPushInput {
  const manifest: ServerManifest = {
    version: 1,
    server: 'alpha',
    updated_at: '2026-01-01T00:00:00.000Z',
    skills: {
      keep: state({ local_hash: 'k', remote_hash: 'k', recorded_hash: 'k', local_presence: 'present' }),
      gone: state({ remote_hash: 'g', recorded_hash: 'g', status: 'missing-local', local_presence: 'missing' })
    }
  };
  return {
    manifest,
    sourcesComplete: true,
    unreadableSources: [],
    included: () => true,
    includeState: { kind: 'list', skills: new Set(['keep', 'gone', 'quiet']) },
    preserveRemoteSkills: false,
    remoteSkills: ['keep', 'gone', 'orph'],
    remoteUnreadable: [],
    keep: () => false,
    preserveObservedEdit: () => false,
    ...overrides
  };
}

describe('planPush deletion rules', () => {
  it('unreadable source authorises no deletion', () => {
    const plan = planPush(input({ sourcesComplete: false, unreadableSources: ['broken'], included: (skill) => skill !== 'orph' }));

    expect({
      deletions: plan.deletions,
      unverifiable: plan.warnings.filter((warning) => warning.code === 'local-presence-unverifiable').map((warning) => warning.detail)
    }).toEqual({ deletions: [], unverifiable: [expect.stringContaining('broken')] });
  });

  it('ignored skill is not deleted', () => {
    const base = input({});
    base.manifest.skills.quiet = state({ remote_hash: 'q', recorded_hash: 'q', direction: 'push', status: 'local-changed', local_presence: 'ignored' });
    const plan = planPush({ ...base, remoteSkills: ['keep', 'gone', 'quiet'] });

    expect({
      deletions: plan.deletions,
      kept: plan.warnings.filter((warning) => warning.code === 'source-ignored-kept').map((warning) => warning.detail)
    }).toEqual({ deletions: ['gone'], kept: ['quiet'] });
  });
});
