// Orca #644: wall-clock and call counts of `syncskill push` for N changed skills against the local fake remote
// (tests/helpers/local-remote.ts: real receiver and real rsync, ssh replaced by a local shell -- so this measures process
// and Node start cost, not network round trips, which only make the per-skill shape worse).
// Run: SYNCSKILL_DIST=<repo>/dist/index.js node --import tsx docs/research/2026-12-08-batched-push-bench.mts
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLocalRemote } from '../../tests/helpers/local-remote.js';

const dist = process.env.SYNCSKILL_DIST!;
const counts = (process.env.BENCH_N ?? '1,10,30').split(',').map(Number);
const rounds = Number(process.env.BENCH_ROUNDS ?? 3);
for (const n of counts) {
  const samples: number[] = [];
  let calls = { rsync: 0, ssh: 0 };
  for (let r = 0; r < rounds; r++) {
    const remote = await createLocalRemote();
    const names = Array.from({ length: n }, (_, i) => `s${i}`);
    await mkdir(join(remote.root, 'remote', 'agents', 'claude'), { recursive: true });
    await writeFile(join(remote.syncDir, 'config.json'), JSON.stringify({ version: 1, conflict_resolution: 'manual', agents: {}, links: {}, sources: {},
      servers: { alpha: { host: 'alpha.test', remote_repo: remote.remoteRoot, remote_agents: { claude: join(remote.root, 'remote', 'agents', 'claude') }, skills: { include: names } } } }));
    for (const name of names) { await mkdir(join(remote.syncDir, 'skills', name), { recursive: true }); await writeFile(join(remote.syncDir, 'skills', name, 'SKILL.md'), `# ${name}\n`); }
    const started = performance.now();
    const run = spawnSync(process.execPath, [dist, '--sync-dir', remote.syncDir, '--json', 'push', 'alpha', '-y'], { encoding: 'utf8', env: { ...process.env, ...remote.env } });
    samples.push(performance.now() - started);
    if (run.status !== 0) throw new Error(run.stdout + run.stderr);
    const log = (await readFile(remote.log, 'utf8')).split('\n').filter(Boolean);
    calls = { rsync: log.filter((line) => line.startsWith('rsync -az')).length, ssh: log.filter((line) => line.startsWith('ssh ')).length };
    await rm(remote.root, { recursive: true, force: true });
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ n, p50ms: Math.round(samples[Math.floor(samples.length / 2)]!), ...calls }));
}
