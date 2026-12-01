// #489: three local truth files were written with a bare writeFile -- a crash mid-write left a truncated JSON file and
// the next run failed with a SyntaxError. They now go through writeJsonAtomic (temp file, fsync, rename, previous
// version kept as .bak), as config.json and the remote manifest already did.
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { saveManifestHistory } from '../../src/core/manifest.js';
import { saveSkillsRegistryV2, getSkillsRegistryPath } from '../../src/core/skills-registry.js';
import { getSyncPaths } from '../../src/config/config.js';

const home = () => mkdtemp(join(tmpdir(), 'ss-489-'));

describe('local truth files are written atomically (#489)', () => {
  it('manifest_history.json keeps the previous version as .bak and leaves no temp file', async () => {
    const dir = await home();
    const { historyFile, syncDir } = getSyncPaths(dir);
    await saveManifestHistory(dir, { version: 1, entries: [] });
    await saveManifestHistory(dir, { version: 1, entries: [{ at: 'x' }] } as never);
    // mutation: write with a bare writeFile again -> no .bak, red
    expect(JSON.parse(await readFile(`${historyFile}.bak`, 'utf8'))).toEqual({ version: 1, entries: [] });
    expect((await readdir(syncDir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('skills-registry.json keeps the previous version as .bak', async () => {
    const dir = await home();
    await saveSkillsRegistryV2(dir, { version: 2, http_baselines: {} });
    await saveSkillsRegistryV2(dir, { version: 2, http_baselines: { a: {} } } as never);
    expect(JSON.parse(await readFile(`${getSkillsRegistryPath(dir)}.bak`, 'utf8'))).toEqual({ version: 2, http_baselines: {} });
  });

  it('the source state and ownership writers use writeJsonAtomic, not a bare writeFile', async () => {
    const text = await readFile(join(__dirname, '../../src/source.ts'), 'utf8');
    for (const name of ['saveSkillOwnershipState', 'saveSourceState']) {
      const body = text.slice(text.indexOf(`async function ${name}`), text.indexOf('\n}\n', text.indexOf(`async function ${name}`)));
      // mutation: put the bare writeFile back -> red
      expect(body, name).toContain('writeJsonAtomic(');
      expect(body, name).not.toMatch(/\bwriteFile\(/);
    }
  });
});
