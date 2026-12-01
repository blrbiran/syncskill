import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Issue 538: a server resolved from config shares one ssh master through a socket directory, by default
 * /tmp/syncskill-<uid> -- the real one a person's own pushes use. Every test (and every CLI child it spawns, which
 * inherits the environment) gets a throwaway directory instead. /tmp, not $TMPDIR: a socket path must stay short.
 */
export default function setup(): () => void {
  const root = mkdtempSync('/tmp/ss-test-');
  process.env.SYNCSKILL_SSH_CONTROL_DIR = join(root, 'mux');
  return () => rmSync(root, { recursive: true, force: true });
}
