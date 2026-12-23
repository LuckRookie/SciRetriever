import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ManuscriptFile } from "./document.js";

/**
 * `files/<manuscript>/`: the manuscript as ordinary files, for when the
 * program does not run. Nothing reads them back.
 */
export class FileMirror {
  /** What each file was last written from; missing until a manuscript is first compared. */
  private readonly known = new Map<string, Map<string, string>>();

  constructor(
    private readonly root: string,
    private readonly assetPath: (sha256: string) => string,
  ) {}

  async write(id: string, files: readonly ManuscriptFile[]): Promise<void> {
    const folder = join(this.root, id);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await realFolder(folder);
    const known = this.known.get(id) ?? (await present(folder));
    this.known.delete(id);
    const wanted = new Set(files.map((file) => file.path));
    for (const path of [...known.keys()].sort().reverse())
      if (!wanted.has(path)) {
        await realFolders(folder, path);
        await rm(join(folder, path), { force: true });
        await dropEmptyFolders(folder, dirname(path));
        known.delete(path);
      }
    for (const file of files) {
      const version =
        file.kind === "text"
          ? createHash("sha256").update(file.text).digest("hex")
          : file.sha256;
      if (known.get(file.path) === version) continue;
      await realFolders(folder, file.path);
      const target = join(folder, file.path);
      // A manuscript has no name that starts with a dot.
      const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
      try {
        if (file.kind === "text")
          await writeFile(temporary, file.text, { flag: "wx", mode: 0o600 });
        else {
          await copyFile(
            this.assetPath(file.sha256),
            temporary,
            constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
          );
          await chmod(temporary, 0o600); // an asset itself is read-only
        }
        await rename(temporary, target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      known.set(file.path, version);
    }
    this.known.set(id, known);
  }
}

/** A folder of ours, never a link to somewhere else. */
async function realFolder(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(path)).isDirectory()) {
    await unlink(path);
    await mkdir(path, { mode: 0o700 });
  }
}

/** The folders a file lies in. */
async function realFolders(folder: string, path: string): Promise<void> {
  const names = path.split("/");
  for (let i = 1; i < names.length; i++)
    await realFolder(join(folder, ...names.slice(0, i)));
}

/** Every file there, whatever is in it. */
async function present(
  folder: string,
  below = "",
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(join(folder, below), {
    withFileTypes: true,
  })) {
    const path = below ? `${below}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      for (const [inner, version] of await present(folder, path))
        found.set(inner, version);
    else found.set(path, "");
  }
  return found;
}

async function dropEmptyFolders(folder: string, below: string): Promise<void> {
  for (let path = below; path !== "."; path = dirname(path))
    try {
      await rmdir(join(folder, path));
    } catch {
      return; // not empty
    }
}
