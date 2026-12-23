#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export function enforceNodeVersion(version, options = {}) {
  const major = Number(/^v?(\d+)(?:\.|$)/.exec(version)?.[1]);
  if (Number.isInteger(major) && major >= 18) return true;

  const message = `E_RECEIVER_NODE_TOO_OLD: receiver requires Node.js 18 or newer; found ${version}\n`;
  (options.write ?? ((value) => process.stderr.write(value)))(message);
  (options.exit ?? ((code) => process.exit(code)))(8);
  return false;
}

// The receiver is always deployed at `<remote_repo>/sync_receiver.mjs`, so its own location is the
// root that is actually in use. Issue #422: hardcoding `$HOME/.syncskill` made a non-default
// `remote_repo` write skills to one tree and read a manifest/config from another.
const scriptDir = dirname(fileURLToPath(import.meta.url));
const syncRoot = process.env.SYNCSKILL_ROOT ? resolve(process.env.SYNCSKILL_ROOT) : scriptDir;
const skillsDir = join(syncRoot, 'skills');
const manifestFile = join(syncRoot, 'manifest.json');
const configFile = join(syncRoot, 'receiver_config.json');

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return fallback;
    }

    throw error;
  }
}

async function readStdin() {
  let stdin = '';
  process.stdin.setEncoding('utf8');

  for await (const chunk of process.stdin) {
    stdin += chunk;
  }

  return stdin;
}

const isGitMetadata = (name) => name.toLowerCase() === '.git';
const GIT_METADATA_REFUSED = 'Git checkout metadata is not part of a managed skill';

// Git metadata is not skill content: reading skips it, a transfer that carries it is refused (spec 2026-12-23).

async function assertCleanSkillTree(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (isGitMetadata(entry.name)) throw new Error(GIT_METADATA_REFUSED);
    if (entry.isDirectory()) await assertCleanSkillTree(join(dir, entry.name));
  }
}

async function collectFileEntries(rootDir, currentDir = rootDir) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (isGitMetadata(entry.name)) continue;
    const fullPath = join(currentDir, entry.name);

    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      files.push(...(await collectFileEntries(rootDir, fullPath)));
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    files.push({
      relativePath: relative(rootDir, fullPath).replaceAll('\\', '/'),
      contents: await readFile(fullPath)
    });
  }

  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

async function collectSkillData(rootDir, currentDir = rootDir) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files = [];
  const symlinks = [];

  for (const entry of entries) {
    if (isGitMetadata(entry.name)) continue;
    if (entry.name.includes('\\') || (currentDir === rootDir && entry.name === '__proto__')) throw new Error('JSON skill payload contains an unsupported filename');
    const fullPath = join(currentDir, entry.name);
    const relativePath = relative(rootDir, fullPath).replaceAll('\\', '/');

    if (entry.isSymbolicLink()) {
      const target = await readlink(fullPath);
      symlinks.push({ relativePath, target });
      continue;
    }

    if (entry.isDirectory()) {
      const nested = await collectSkillData(rootDir, fullPath);
      files.push(...nested.files);
      symlinks.push(...nested.symlinks);
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    files.push({
      relativePath,
      contents: await readFile(fullPath)
    });
  }

  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  symlinks.sort((left, right) => left.relativePath.localeCompare(right.relativePath));

  return { files, symlinks };
}

async function hashSkillDirectory(skillDir) {
  const hash = createHash('md5');

  for (const file of await collectFileEntries(skillDir)) {
    hash.update(Buffer.from(file.relativePath, 'utf8'));
    hash.update(file.contents);
  }

  return hash.digest('hex');
}

function manifestInvalidError(error) {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `manifest-invalid: ${manifestFile} is not valid JSON (${detail}); restore ${manifestFile}.bak or remove the file to start fresh`
  );
}

// Issue #427: return null when the manifest is absent, and a named error (not the raw SyntaxError)
// when it exists but does not parse, so status/push/pull point at the .bak recovery copy.
async function readManifestOrNull() {
  let text;
  try {
    text = await readFile(manifestFile, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw manifestInvalidError(error);
  }
}

async function readManifest() {
  return (await readManifestOrNull()) ?? {
    version: 1,
    server: 'remote',
    updated_at: new Date().toISOString(),
    skills: {}
  };
}

// A corrupt current manifest is not a safe backup source: it must not clobber the last good .bak.
// The atomic replace below still repairs the manifest itself.
async function backupManifest(file) {
  let previous;
  try {
    previous = await readFile(file, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  try {
    JSON.parse(previous);
  } catch {
    return;
  }
  await writeFile(`${file}.bak`, previous, 'utf8');
}

// Spec 2026-12-02 §5.3: a manifest this receiver cannot read (version present and not 1) is copied once to
// manifest.legacy-v<N>.json before anything replaces it. An existing copy is never overwritten; `.bak` is.
async function keepLegacyManifest() {
  const current = await readManifestOrNull().catch(() => null);
  const version = current?.version;
  if (version === undefined || version === null || version === 1) return;
  const legacyFile = join(syncRoot, `manifest.legacy-v${String(version).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  try {
    await copyFile(manifestFile, legacyFile, constants.COPYFILE_EXCL);
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

// Issue #427: two writers used to `writeFile` the manifest directly, so a crash mid-write truncated
// the remote truth. Serialize to a sibling temp file and rename(2) it into place instead.
async function writeManifestAtomic(manifest) {
  await mkdir(syncRoot, { recursive: true });
  await keepLegacyManifest();
  await backupManifest(manifestFile);
  const temporary = `${manifestFile}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await rename(temporary, manifestFile);
}

async function writeManifestFromStdin() {
  const manifest = JSON.parse(await readStdin());
  await writeManifestAtomic(manifest);
}

function validateRelativePath(basePath, relativePath) {
  if (relativePath.split('/').some(isGitMetadata)) throw new Error(GIT_METADATA_REFUSED);
  if (isAbsolute(relativePath)) {
    throw new Error(`Invalid skill entry: ${relativePath}`);
  }

  const destination = resolve(basePath, relativePath);
  const relativeDestination = relative(basePath, destination);

  if (relativeDestination === '..' || relativeDestination.startsWith('../') || relativeDestination.startsWith('..\\')) {
    throw new Error(`Invalid skill entry: ${relativePath}`);
  }

  return destination;
}

function validateSymlinkTarget(targetDir, linkPath, target) {
  if (isAbsolute(target)) {
    throw new Error(`Invalid symlink target (absolute path): ${target}`);
  }
  const linkDir = dirname(resolve(targetDir, linkPath));
  const resolvedTarget = resolve(linkDir, target);
  const relativeResolved = relative(targetDir, resolvedTarget);
  if (relativeResolved === '..' || relativeResolved.startsWith('../') || relativeResolved.startsWith('..\\')) {
    throw new Error(`Invalid symlink target (escapes skill directory): ${target}`);
  }
}

// Issue #425: a push used to rsync straight into the live skill directory. An interrupted transfer left a half tree,
// and the next status/pull read it as the remote truth. Both write paths now build a sibling staging directory and swap
// it in with rename(2); a rejected or interrupted build leaves the old tree untouched.
function freshSibling(name, kind) {
  return join(skillsDir, `.${name}.${kind}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
}

async function swapSkillDirectory(name, preparedDir) {
  await assertCleanSkillTree(preparedDir);
  const targetDir = join(skillsDir, name);
  const backupDir = freshSibling(name, 'backup');
  let hadTarget = false;
  try {
    await rename(targetDir, backupDir);
    hadTarget = true;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }

  try {
    await rename(preparedDir, targetDir);
  } catch (error) {
    if (hadTarget) await rename(backupDir, targetDir).catch(() => {});
    throw error;
  }

  // The new tree is live: an old one that cannot be moved aside stays as the backup sibling.
  if (hadTarget) await discardSkillTree(backupDir, name).catch(() => {});
}

// One that cannot be searched counts as holding it.
async function holdsGitMetadata(dir) {
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isGitMetadata(entry.name) || (entry.isDirectory() && await holdsGitMetadata(join(dir, entry.name)))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// Spec 2026-12-23 rule 3: a replaced or removed tree that holds `.git` may be someone's repository. It is renamed whole into
// `replaced/`, beside the skills directory; any other tree is deleted. The local side has the same rule (skill-tree.ts).
async function discardSkillTree(dir, name) {
  const info = await lstat(dir);
  if (!info.isDirectory() || !await holdsGitMetadata(dir)) {
    await rm(dir, { recursive: true, force: true });
    return;
  }
  const keptRoot = join(dirname(realpathSync(skillsDir)), 'replaced');
  await mkdir(keptRoot, { recursive: true });
  await rename(dir, join(keptRoot, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`));
}

async function removeSkills(names) {
  for (const name of names) if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Invalid skill name: ${name}`);
  for (const name of names) {
    await discardSkillTree(join(skillsDir, name), name).catch((error) => {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    });
  }
}

async function importSkill(name) {
  const data = JSON.parse(await readStdin());
  const stagingDir = freshSibling(name, 'staging');

  await mkdir(skillsDir, { recursive: true });
  await mkdir(stagingDir, { recursive: true });

  // Handle both new format (with files/symlinks) and legacy format (just files)
  const files = data.files ?? data;
  const symlinks = data.symlinks ?? {};

  try {
    for (const [relativePath, base64] of Object.entries(files)) {
      const destination = validateRelativePath(stagingDir, relativePath);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, Buffer.from(base64, 'base64'));
    }

    for (const [relativePath, target] of Object.entries(symlinks)) {
      const destination = validateRelativePath(stagingDir, relativePath);
      validateSymlinkTarget(stagingDir, relativePath, target);
      await mkdir(dirname(destination), { recursive: true });
      await symlink(target, destination);
    }

    await swapSkillDirectory(name, stagingDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

// rsync performs the transfer itself, so it stages on the remote and asks the receiver to promote that directory.
async function promoteSkill(name, stagingPath) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const stagingDir = resolve(stagingPath);
  const skillsRoot = resolve(skillsDir);
  if (dirname(stagingDir) !== skillsRoot || !stagingDir.startsWith(join(skillsRoot, `.${name}.staging-`))) {
    throw new Error(`Invalid staging directory for ${name}: ${stagingPath}`);
  }
  try {
    const info = await lstat(stagingDir);
    if (!info.isDirectory()) throw new Error(`Staging directory is not a directory: ${stagingPath}`);
    await swapSkillDirectory(name, stagingDir);
  } catch (error) {
    // Issue #426: a promote that cannot consume the staging tree leaves nothing behind. The
    // transport's own best-effort cleanup covers the case where this process never ran.
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Orca #644 (batched skill transfer, spec 2026-12-08): one rsync carries every skill of a push into one batch root, a
// direct child of skills/ named `..batch.staging-<id>` -- a name no skill's own staging tree can take (a skill name never
// starts with a dot), so `promote-skill` can never be pointed at it and `scan-skills` (which skips dot entries) never lists
// it. Each `<batch>/<name>` is promoted with the same swap as `promote-skill`; one skill's failure is reported, not thrown,
// so the others still go (#623). The batch root is removed whatever happened (#426: nothing left behind).
const BATCH_STAGING = /^\.\.batch\.staging-[A-Za-z0-9_-]+$/;
async function promoteSkills(batchPath) {
  const batchDir = resolve(batchPath);
  const skillsRoot = resolve(skillsDir);
  if (dirname(batchDir) !== skillsRoot || !BATCH_STAGING.test(basename(batchDir))) {
    throw new Error(`Invalid batch staging directory: ${batchPath}`);
  }
  const promoted = [];
  const failed = [];
  try {
    const names = JSON.parse(await readStdin());
    if (!Array.isArray(names)) throw new Error('promote-skills expects a JSON array of skill names on stdin');
    for (const name of names) {
      try {
        if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Invalid skill name: ${String(name)}`);
        const prepared = join(batchDir, name);
        const info = await lstat(prepared);
        if (!info.isDirectory()) throw new Error(`Staged skill is not a directory: ${name}`);
        await swapSkillDirectory(name, prepared);
        promoted.push(name);
      } catch (error) {
        failed.push({ skill: String(name), message: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    await rm(batchDir, { recursive: true, force: true }).catch(() => {});
  }
  process.stdout.write(`${JSON.stringify({ promoted, failed })}\n`);
}

// Issue #426: the push path may have written a staging tree that never reached promote. Only a
// direct child of skills/ named like a staging tree is removable; live skills and backup siblings
// never match.
async function removeStaging(stagingPath) {
  const stagingDir = resolve(stagingPath);
  const skillsRoot = resolve(skillsDir);
  if (dirname(stagingDir) !== skillsRoot || !(/^\.[A-Za-z0-9_-]+\.staging-/.test(basename(stagingDir)) || BATCH_STAGING.test(basename(stagingDir)))) {
    throw new Error(`Refusing to remove a non-staging path: ${stagingPath}`);
  }
  await rm(stagingDir, { recursive: true, force: true });
}

const DEFAULT_STAGING_MIN_AGE_MS = 24 * 60 * 60 * 1000;

// Issue #426 follow-up: swapSkillDirectory renames the live tree to a `.<skill>.backup-*` sibling, then renames
// the prepared tree in; a crash between the two renames leaves that backup as the only copy and no live tree.
// `recover-backup` puts such a backup back. It never replaces a live tree (that is a real skill, not a corpse),
// and it never guesses between two backups of one skill -- which is the truth is not code's call.
async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function recoverBackup(args) {
  const apply = args.includes('--apply');
  const recovered = [];
  const skipped = [];
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      process.stdout.write(`${JSON.stringify({ recovered, skipped })}\n`);
      return;
    }
    throw error;
  }

  const backupsBySkill = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^\.([A-Za-z0-9_-]+)\.backup-/.exec(entry.name);
    if (!match) continue;
    const list = backupsBySkill.get(match[1]) ?? [];
    list.push(join(skillsDir, entry.name));
    backupsBySkill.set(match[1], list);
  }

  for (const skill of [...backupsBySkill.keys()].sort()) {
    const backups = backupsBySkill.get(skill).sort();
    const liveDir = join(skillsDir, skill);
    if (await pathExists(liveDir)) {
      skipped.push({ skill, reason: 'live-present', backups });
      continue;
    }
    if (backups.length > 1) {
      skipped.push({ skill, reason: 'ambiguous', backups });
      continue;
    }
    if (apply) await rename(backups[0], liveDir);
    recovered.push({ skill, from: backups[0], to: liveDir });
  }

  process.stdout.write(`${JSON.stringify({ applied: apply, recovered, skipped })}\n`);
}

async function directorySize(dirPath) {
  let total = 0;
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(fullPath);
    } else if (entry.isFile()) {
      total += (await lstat(fullPath)).size;
    }
  }
  return total;
}

function parsePruneOptions(args) {
  let apply = false;
  let olderThanMs = DEFAULT_STAGING_MIN_AGE_MS;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--apply') {
      apply = true;
    } else if (args[index] === '--older-than-ms') {
      const value = Number(args[index + 1]);
      if (Number.isFinite(value) && value >= 0) olderThanMs = value;
      index += 1;
    }
  }
  return { apply, olderThanMs };
}

// Issue #426: orphan staging trees are invisible to status/scan. Prune them by age; only
// `.<skill>.staging-*` children of skills/ are candidates, and the default age keeps a push that is
// still running safe even when the receiver is called directly.
async function pruneStaging(args) {
  const { apply, olderThanMs } = parsePruneOptions(args);
  const now = Date.now();
  const pruned = [];
  const skipped = [];
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      process.stdout.write(`${JSON.stringify({ applied: apply, pruned, skipped })}\n`);
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // A batch root (`..batch.staging-*`) is a leftover like any other; it names no single skill.
    const match = /^\.([A-Za-z0-9_-]+)\.staging-/.exec(entry.name) ?? (BATCH_STAGING.test(entry.name) ? [entry.name, '(batch)'] : null);
    if (!match) continue;
    const fullPath = join(skillsDir, entry.name);
    const stats = await lstat(fullPath);
    const record = {
      skill: match[1],
      name: entry.name,
      path: fullPath,
      age_ms: Math.max(0, Math.round(now - stats.mtimeMs)),
      bytes: await directorySize(fullPath)
    };
    if (record.age_ms >= olderThanMs) {
      pruned.push(record);
    } else {
      skipped.push(record);
    }
  }

  pruned.sort((left, right) => left.name.localeCompare(right.name));
  skipped.sort((left, right) => left.name.localeCompare(right.name));
  if (apply) {
    for (const record of pruned) {
      await rm(record.path, { recursive: true, force: true });
    }
  }
  process.stdout.write(`${JSON.stringify({ applied: apply, pruned, skipped })}\n`);
}

async function exportSkill(name) {
  const targetDir = join(skillsDir, name);
  const data = await collectSkillData(targetDir);

  const files = {};
  for (const entry of data.files) {
    files[entry.relativePath] = entry.contents.toString('base64');
  }

  const symlinks = {};
  for (const entry of data.symlinks) {
    symlinks[entry.relativePath] = entry.target;
  }

  process.stdout.write(`${JSON.stringify({ files, symlinks })}\n`);
}

// #619, spec 2026-12-02 §5.3: the remote truth is the canonical `skills/<name>` copy. The agent dirs hold symlinks
// after `apply`, so hashing their real directories answered `{}`. Dot entries are staging/backup trees. Any entry that
// is not a real directory is named in `unreadable` and gets no hash: it is neither present nor absent.
async function scanSkills() {
  const manifest = await readManifest();
  const hashes = {};
  const unreadable = [];
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch((error) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  });

  for (const entry of entries.filter((item) => !item.name.startsWith('.')).sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isDirectory()) {
      try {
        hashes[entry.name] = await hashSkillDirectory(join(skillsDir, entry.name));
      } catch {
        unreadable.push(entry.name);
      }
    } else {
      unreadable.push(entry.name);
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      manifest_version: manifest.version ?? null,
      manifest,
      remote_hashes: hashes,
      unreadable
    })}\n`
  );
}

// #561: with no declared agents there is nothing to scan; name which candidate skill dirs (`--candidate name=path`,
// from the controller) exist here, as suggestions only. Nothing is adopted.
async function suggestAgents(args) {
  const suggested = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '--candidate' || typeof args[index + 1] !== 'string') continue;
    const value = args[index + 1];
    const separator = value.indexOf('=');
    if (separator <= 0) continue;
    const name = value.slice(0, separator);
    const path = value.slice(separator + 1);
    const info = await stat(resolve(path.replace(/^~(?=\/|$)/, homedir()))).catch(() => null);
    if (info?.isDirectory()) suggested.push({ name, path });
  }
  return suggested;
}

async function scanAgents(args = []) {
  const config = await readJson(configFile, { remote_agents: {} });
  const declared = Object.values(config.remote_agents ?? {}).some((path) => typeof path === 'string');
  const discoveredAgents = [];
  const attachedSkills = new Set();

  for (const [agent, agentPath] of Object.entries(config.remote_agents ?? {})) {
    if (typeof agentPath !== 'string') {
      continue;
    }

    const resolvedPath = resolve(agentPath.replace(/^~(?=\/|$)/, homedir()));
    const entries = await readdir(resolvedPath, { withFileTypes: true }).catch((error) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`Missing remote skill root for ${agent}: ${agentPath}`);
      }

      throw error;
    });
    const symlinkedSkills = [];
    const directorySkills = [];

    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isSymbolicLink()) {
        symlinkedSkills.push(entry.name);
        attachedSkills.add(entry.name);
        continue;
      }

      if (entry.isDirectory()) {
        directorySkills.push(entry.name);
        attachedSkills.add(entry.name);
      }
    }

    discoveredAgents.push({
      name: agent,
      path: agentPath,
      symlinked_skills: symlinkedSkills,
      directory_skills: directorySkills
    });
  }

  const remoteOnlySkills = (await readdir(skillsDir, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !attachedSkills.has(entry.name))
    .map((entry) => entry.name)
    .sort();

  process.stdout.write(`${JSON.stringify({
    discovered_agents: discoveredAgents.sort((left, right) => left.name.localeCompare(right.name)),
    remote_only_skills: remoteOnlySkills,
    ...(declared ? {} : { suggested_agents: await suggestAgents(args) })
  })}\n`);
}

async function probeAccess() {
  const manifestExists = (await readManifestOrNull()) !== null;
  const config = await readJson(configFile, { remote_agents: {} });
  const remoteAgentResults = [];

  for (const [agent, agentPath] of Object.entries(config.remote_agents ?? {})) {
    if (typeof agentPath !== 'string') {
      continue;
    }

    const resolvedPath = resolve(agentPath.replace(/^~(?=\/|$)/, homedir()));

    try {
      await access(resolvedPath);
      remoteAgentResults.push({ check: `remote_agent:${agent}`, ok: true, detail: agentPath });
    } catch {
      remoteAgentResults.push({ check: `remote_agent:${agent}`, ok: false, detail: `missing: ${agentPath}` });
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      checks: [
        { check: 'manifest', ok: manifestExists, detail: manifestExists ? 'manifest readable' : `missing: ${manifestFile}` },
        ...remoteAgentResults
      ]
    })}\n`
  );
}

async function applyLinks(preserveRemoteSkills) {
  const manifest = await readManifest();
  const config = await readJson(configFile, { remote_agents: {} });
  const takeoverWarnings = [];
  const hasLinksConfig = typeof config.links === 'object' && config.links !== null && !Array.isArray(config.links);
  const expectedSkills = new Set();
  const materializableSkills = new Set();
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  const isUnverifiable = (name) => manifest.skills[name]?.remote_presence === 'unverifiable';
  for (const entry of entries) {
    if (entry.name.startsWith('.') || isUnverifiable(entry.name)) continue;
    const listed = manifest.skills[entry.name]?.remote_hash != null;
    if (entry.isDirectory()) {
      if (!listed) continue;
      materializableSkills.add(entry.name);
    } else if (!listed && !(hasLinksConfig && Object.hasOwn(config.links, entry.name))) {
      continue;
    }
    // An expected but unverifiable canonical item can still back a usable link. Do not unlink or materialize it.
    expectedSkills.add(entry.name);
  }
  const expectedSkillsByAgent = Object.fromEntries(
    Object.keys(config.remote_agents ?? {}).map((agent) => [agent, new Set()])
  );

  if (hasLinksConfig) {
    for (const skill of expectedSkills) {
      const targets = Array.isArray(config.links[skill])
        ? config.links[skill].filter((item) => typeof item === 'string')
        : [];

      if (targets.includes('*')) {
        for (const agent of Object.keys(expectedSkillsByAgent)) {
          expectedSkillsByAgent[agent].add(skill);
        }
        continue;
      }

      for (const agent of targets) {
        expectedSkillsByAgent[agent]?.add(skill);
      }
    }
  }

  for (const [agent, agentDir] of Object.entries(config.remote_agents ?? {})) {
    if (typeof agentDir !== 'string') {
      continue;
    }

    const expectedAgentSkills = hasLinksConfig
      ? expectedSkillsByAgent[agent] ?? new Set()
      : expectedSkills;
    const resolvedAgentDir = resolve(agentDir.replace(/^~(?=\/|$)/, homedir()));
    await mkdir(resolvedAgentDir, { recursive: true });

    for (const entry of await readdir(resolvedAgentDir, { withFileTypes: true })) {
      if (!expectedAgentSkills.has(entry.name) && entry.isSymbolicLink()
        && !isUnverifiable(entry.name) && (!preserveRemoteSkills || materializableSkills.has(entry.name))) {
        await unlink(join(resolvedAgentDir, entry.name));
      }
    }

    for (const skill of [...expectedAgentSkills].sort()) {
      if (!materializableSkills.has(skill)) continue;
      const sourceDir = join(skillsDir, skill);
      const targetDir = join(resolvedAgentDir, skill);

      try {
        const stats = await lstat(targetDir);

        if (stats.isSymbolicLink()) {
          await unlink(targetDir);
        } else {
          takeoverWarnings.push(`W_TAKEOVER_NEEDED: ${agent}/${skill} is not a syncskill-managed symlink; use \`remote takeover\` to replace`);
          continue;
        }
      } catch {
        // nothing to clean
      }

      await symlink(sourceDir, targetDir, 'dir');
    }
  }

  for (const warning of takeoverWarnings) {
    process.stderr.write(`${warning}\n`);
  }

  return manifest;
}

async function receiverConfigMode() {
  const current = await lstat(configFile).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (current && !current.isFile()) throw new Error(`Refusing to publish to non-regular file: ${configFile}`);
  return current ? current.mode & 0o777 : 0o600;
}

async function writeReceiverConfigAtomic(config) {
  await receiverConfigMode();
  const temporary = `${configFile}.tmp-${randomUUID()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(config, 'utf8');
    await handle.chmod(await receiverConfigMode());
    await handle.close();
    await rename(temporary, configFile);
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

// Orca #644: publish the manifest and config before applying links. A config failure leaves
// the published manifest visible and stops before links.
async function finishPush() {
  const payload = JSON.parse(await readStdin());
  if (typeof payload?.manifest !== 'string' || typeof payload.receiver_config !== 'string' || typeof payload.preserve_remote_skills !== 'boolean') {
    throw new Error('Invalid finish-push payload');
  }
  await writeManifestAtomic(JSON.parse(payload.manifest));
  await writeReceiverConfigAtomic(payload.receiver_config);
  await applyLinks(payload.preserve_remote_skills);
  process.stdout.write(`${JSON.stringify({ links_applied: true })}\n`);
}

async function main() {
  if (!enforceNodeVersion(process.versions.node)) return;

  const [command, arg, arg2] = process.argv.slice(2);

  if (command === 'manifest') {
    process.stdout.write(`${JSON.stringify(await readManifest())}\n`);
  } else if (command === 'write-manifest') {
    await writeManifestFromStdin();
  } else if (command === 'import-skill' && typeof arg === 'string') {
    await importSkill(arg);
  } else if (command === 'promote-skill' && typeof arg === 'string' && typeof arg2 === 'string') {
    await promoteSkill(arg, arg2);
  } else if (command === 'promote-skills' && typeof arg === 'string') {
    await promoteSkills(arg);
  } else if (command === 'remove-skills') {
    await removeSkills(process.argv.slice(3));
  } else if (command === 'remove-staging' && typeof arg === 'string') {
    await removeStaging(arg);
  } else if (command === 'prune-staging') {
    await pruneStaging(process.argv.slice(3));
  } else if (command === 'recover-backup') {
    await recoverBackup(process.argv.slice(3));
  } else if (command === 'export-skill' && typeof arg === 'string') {
    await exportSkill(arg);
  } else if (command === 'scan-skills') {
    await scanSkills();
  } else if (command === 'scan-agents') {
    await scanAgents(process.argv.slice(3));
  } else if (command === 'probe-access') {
    await probeAccess();
  } else if (command === 'apply-links-only') {
    if (arg !== undefined && arg !== '--preserve-remote-skills') throw new Error(`Invalid apply-links-only option: ${arg}`);
    await applyLinks(arg === '--preserve-remote-skills');
    process.stdout.write(`${JSON.stringify({ links_applied: true })}\n`);
  } else if (command === 'finish-push') {
    await finishPush();
  } else if (command === 'apply' || command === 'apply-preserving-skills') {
    // Old controllers keep working, but must not use apply as an implicit skill cleanup operation.
    const manifest = await applyLinks(command === 'apply-preserving-skills');
    process.stdout.write(`${JSON.stringify(manifest)}\n`);
  } else {
    throw new Error(`Unsupported receiver command: ${command ?? ''}`.trim());
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}
