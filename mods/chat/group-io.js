// Group Chat snapshot file access (spec #34): reads are uncapped (`fs.readFile`)
// because a long chat outgrows the app's 1 MiB `readTextFile`, and a write is a
// compare-and-swap through the app's atomic `writeTextFile(path, text, current)`.
// A conflict is normalized to `err.conflict = true`, which GroupStore retries.
export function createGroupIo({ fs, writeTextFile }) {
  const conflict = (path) => Object.assign(new Error(`${path} changed on disk`), { conflict: true });
  return {
    readFile: async (path) => {
      try { return await fs.readFile(path, "utf8"); } catch { return null; }
    },
    write: async (path, text, prev = null) => {
      const dir = path.slice(0, path.lastIndexOf("/"));
      if (dir) await fs.mkdir(dir, { recursive: true });
      if (prev == null && typeof fs.access === "function") {
        // Creating a file that already exists is a conflict, not an overwrite.
        const exists = await fs.access(path).then(() => true, () => false);
        if (exists) throw conflict(path);
      }
      try {
        await writeTextFile(path, text, prev ?? null);
      } catch (error) {
        if (error?.conflict === true) throw error;
        if (error?.code === "EEXIST" || /changed on disk|already exists|EEXIST/i.test(String(error?.message ?? ""))) {
          throw conflict(path);
        }
        throw error;
      }
    },
  };
}
