// Omega's local sandbox fsyncs directories to persist workspace ownership. Windows refuses that
// with EPERM. We swallow ONLY that error, ONLY on win32, so Omega's durability guarantee for
// directory entries is weaker on this machine. Listed under limitations in the top-level notes.
// Importing this module installs the patch; import it before any Omega module.
import fs from "node:fs";

export const shimInstalled = (() => {
  if (process.platform !== "win32") return false;
  const fd = fs.openSync(process.execPath, "r");
  fs.closeSync(fd);
  return fs.promises.open(process.execPath, "r").then(async (fh) => {
    const proto = Object.getPrototypeOf(fh);
    const origSync = proto.sync;
    proto.sync = async function (...a) {
      try { return await origSync.apply(this, a); }
      catch (e) { if (e && e.code === "EPERM") return undefined; throw e; }
    };
    await fh.close();
    return true;
  });
})();
await shimInstalled;
