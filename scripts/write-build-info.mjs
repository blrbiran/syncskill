#!/usr/bin/env node
// R10-F (master spec §9.15.F): the build identity of this checkout, so `syncskill --version --json` and a later release
// check can name the exact commit and bytes a running CLI loaded. Same shape as Orca's and ccloop's
// `dist/build-info.json`; this repo had none.
//
//   node scripts/write-build-info.mjs [--dist <dir>] [--checkout <dir>]
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const argOf = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const checkout = resolve(argOf("--checkout", join(dirname(fileURLToPath(import.meta.url)), "..")));
const dist = resolve(argOf("--dist", join(checkout, "dist")));

function git(...rest) {
  try { return execFileSync("/usr/bin/git", ["-C", checkout, ...rest], { encoding: "utf8" }).trim(); }
  catch { return null; }
}

/** Every compiled file by (path, size, sha256), sorted, hashed into one tree digest. */
function treeDigest() {
  if (!existsSync(dist)) return { treeSha256: null, files: 0 };
  const rows = [];
  for (const item of readdirSync(dist, { withFileTypes: true, recursive: true })) {
    if (!item.isFile()) continue;
    const file = join(item.parentPath, item.name);
    const path = relative(dist, file);
    if (path === "build-info.json") continue;
    const bytes = readFileSync(file);
    rows.push(`${path}\0${bytes.length}\0${createHash("sha256").update(bytes).digest("hex")}`);
  }
  rows.sort();
  if (rows.length === 0) return { treeSha256: null, files: 0 };
  return { treeSha256: `sha256:${createHash("sha256").update(rows.join("\n")).digest("hex")}`, files: rows.length };
}

if (!existsSync(dist)) { console.error(`write-build-info: ${dist} does not exist; run tsc first`); process.exit(1); }
const version = (() => { try { return JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version ?? null; } catch { return null; } })();
const { treeSha256, files } = treeDigest();
const info = {
  schema: "syncskill-build-info-v1",
  commit: git("rev-parse", "HEAD"),
  dirty: (git("status", "--porcelain") ?? "") !== "",
  version, treeSha256, files,
  builtAt: new Date().toISOString(),
  node: process.version,
};
writeFileSync(join(dist, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`, { mode: 0o644 });
console.log(`build-info: ${info.commit ?? "no-git"}${info.dirty ? " (dirty)" : ""} ${treeSha256 ?? ""} ${files} files`);
