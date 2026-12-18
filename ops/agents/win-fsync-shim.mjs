// Windows fsync shim for Omega's local sandbox.
//
// Omega's sandbox calls fsync on directory handles to persist workspace ownership entries.
// Windows refuses that with EPERM. This module swallows EPERM from FileHandle.sync, and only
// on win32. Side effect: durability of directory entries for Omega's sandbox workspaces on
// Windows is weakened. This is listed under limitations in the top-level notes.
//
// Importing this module installs the patch. Import it before any Omega module.

import fs from "node:fs";

// Set once during install; read it through isShimInstalled().
export const shim = { installed: false };

export function isShimInstalled() {
  return shim.installed;
}

if (process.platform === "win32") {
  // Any file works; we only need a FileHandle instance to reach its prototype.
  const handle = await fs.promises.open(process.execPath, "r");
  try {
    const proto = Object.getPrototypeOf(handle);
    const originalSync = proto.sync;
    proto.sync = async function (...args) {
      try {
        return await originalSync.apply(this, args);
      } catch (err) {
        if (err && err.code === "EPERM") return undefined;
        throw err;
      }
    };
    shim.installed = true;
  } finally {
    await handle.close();
  }
}
