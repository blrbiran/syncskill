import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { useTempDirs } from "../helpers/temp-dir.js";
import { clearCalls, createLocalRemote, readCalls, resultData, runCli, type LocalRemote } from "../helpers/local-remote.js";

/**
 * Orca #644 R10-E (spec docs/superpowers/specs/2026-12-10-pull-batching-design.md): a pull of N skills starts N
 * rsyncs, one per skill (`pullSkillDirectory`), while a push has batched since 2026-12-08. The criterion is the
 * counted rsync calls: one rsync for the batch, with per-skill fallback only where rsync cannot carry a skill.
 */
describe("batched pull (Orca #644 R10-E)", { timeout: 60_000 }, () => {
  const tempDirs = useTempDirs();

  async function remoteWithSkills(names: string[]): Promise<LocalRemote> {
    const remote = await createLocalRemote();
    tempDirs.push(remote.root);
    await mkdir(join(remote.syncDir, "skills"), { recursive: true });
    for (const name of names) {
      await mkdir(join(remote.syncDir, "skills", name), { recursive: true });
      await writeFile(join(remote.syncDir, "skills", name, "SKILL.md"), `# ${name}\n`, "utf8");
    }
    await mkdir(join(remote.root, "remote", "agents", "claude"), { recursive: true });
    await writeFile(join(remote.syncDir, "config.json"), `${JSON.stringify({
      version: 1, conflict_resolution: "manual", agents: {}, links: {}, sources: {},
      servers: { alpha: { host: "alpha.test", remote_repo: remote.remoteRoot, remote_agents: { claude: join(remote.root, "remote", "agents", "claude") }, skills: { include: names } } }
    }, null, 2)}\n`, "utf8");
    return remote;
  }

  it("pulls three changed skills with one rsync", async () => {
    const remote = await remoteWithSkills(["a", "b", "c"]);
    // Push first so the remote carries the skills and a manifest the pull can read.
    const pushed = runCli(remote, ["--json", "push", "alpha", "-y"]);
    expect(pushed.status, pushed.stderr).toBe(0);
    // Change the remote copies, so every skill is remote-changed and there is real work per skill on the pull.
    for (const name of ["a", "b", "c"]) {
      await writeFile(join(remote.remoteRoot, "skills", name, "SKILL.md"), `# ${name} v2\n`, "utf8");
    }
    await clearCalls(remote);
    const pulled = runCli(remote, ["--json", "pull", "alpha", "-y"]);
    const calls = await readCalls(remote);
    // The fake remote logs both the client and the server side of each rsync; the client side starts with `rsync -az`
    // (the push criterion counts the same way).
    const rsyncClient = calls.filter((call) => call.startsWith("rsync -az"));
    const pulledSkills = ((resultData(pulled)?.pulled ?? []) as Array<{ skill: string }>).map((p) => p.skill).sort();
    expect({
      status: pulled.status,
      pulled: pulledSkills,
      rsync: rsyncClient.length,
    }).toEqual({ status: 0, pulled: ["a", "b", "c"], rsync: 1 });
  });
});
