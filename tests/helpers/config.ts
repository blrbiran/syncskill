import { DEFAULT_PRIVATE_AGENTS, type SyncSkillConfig } from '../../src/config/config.js';

/**
 * A complete config in the shape loadConfig returns (createDefaultConfig's defaults), so a test names only the fields
 * it is about. Production never hands code a config without `profiles` or `private_agents`; a fixture that omits them
 * tests a shape that cannot occur.
 */
export function makeConfig(overrides: Partial<SyncSkillConfig> = {}): SyncSkillConfig {
  return {
    version: 1,
    conflict_resolution: 'manual',
    agents: {},
    links: {},
    profiles: {},
    servers: {},
    sources: {},
    private_agents: [...DEFAULT_PRIVATE_AGENTS],
    ...overrides
  };
}
