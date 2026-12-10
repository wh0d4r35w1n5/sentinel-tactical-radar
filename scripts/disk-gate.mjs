// disk-gate.mjs — refuse to publish an oversized artifact.
//
// build-scanner.mjs imports refuseBigWrite() before appending to the signal
// archive. This module was missing from the repo, so every "Refresh API
// snapshots" run died at module resolve time (ERR_MODULE_NOT_FOUND) from
// 2026-12-09T14:18Z onward. Keep it dependency-free and side-effect-free.
//
// Call shape: refuseBigWrite(file, bytesAboutToBeWritten)
//   bytesAboutToBeWritten > 0 -> gate on that payload size
//   bytesAboutToBeWritten missing/0 -> gate on the file's current size
// Returns a message string when the write must be refused, otherwise null.

import fs from 'node:fs';
import path from 'node:path';

// Any single JSON artifact above this is a bug, not data. api/ artifacts are
// small (market-scanner ~200KB, dashboard bundles ~2MB); 32MB leaves room.
export const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;

export function refuseBigWrite(file, bytesAboutToBeWritten) {
  if (!file) return null;
  const cap = MAX_ARTIFACT_BYTES;
  const pending = Number(bytesAboutToBeWritten);
  try {
    if (Number.isFinite(pending) && pending > cap) {
      return `${path.basename(file)} would be ${pending}B, over the ${cap}B artifact cap`;
    }
    if (!(Number.isFinite(pending) && pending > 0) && fs.existsSync(file)) {
      const size = fs.statSync(file).size;
      if (size > cap) {
        return `${path.basename(file)} is already ${size}B, over the ${cap}B artifact cap`;
      }
    }
  } catch (_) {
    // A stat failure must never block a write.
    return null;
  }
  return null;
}

export default refuseBigWrite;
