Create the file ops/agents/win-fsync-shim.mjs. Touch no other file.
Node 24 ES module with top-level await. Behavioural reference (read it, then write your own implementation, do not copy it): .spec/agents/win-fsync-shim.mjs

Problem: Omega's local sandbox calls fsync on a directory handle, which Windows refuses with EPERM. Importing this module (a side effect, it exports `shimInstalled`) patches that on win32 only.
- On any platform other than win32: do nothing, export shimInstalled = false.
- On win32: open any file with fs.promises.open(process.execPath, "r"), take Object.getPrototypeOf of the returned FileHandle, wrap its async `sync` method so an error with code "EPERM" is swallowed (return undefined) and every other error is rethrown unchanged, close the handle, and export shimInstalled = true. Use top-level `await` so the patch is complete before any importer continues. The wrapped function must call the original with the same `this` and arguments.
Header comment: say this weakens durability of directory entries for Omega's sandbox workspaces on Windows, and that it is listed under limitations in the top-level notes.
