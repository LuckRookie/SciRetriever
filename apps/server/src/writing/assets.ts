import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { WritingError } from "./errors.js";
import { syncFolder } from "./schema.js";

export interface ReceivedFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** `assets/<sha256>`, and `incoming/` for what is not one yet. */
export class AssetFiles {
  private readonly folder: string;
  private readonly incoming: string;

  constructor(root: string) {
    this.folder = join(root, "assets");
    this.incoming = join(root, "incoming");
    // What a killed process was receiving.
    rmSync(this.incoming, { recursive: true, force: true });
    for (const path of [this.folder, this.incoming])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    syncFolder(root);
  }

  readonly path = (sha256: string): string => join(this.folder, sha256);

  /** Bytes into a file of their own, on disk on return; over `limit` they are refused. */
  async receive(
    chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    limit: number,
  ): Promise<ReceivedFile> {
    const path = join(this.incoming, randomUUID());
    const file = await open(path, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of chunks) {
        bytes += chunk.byteLength;
        if (bytes > limit) throw new WritingError("writing-too-large");
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      // Compiling links to it: nothing may change it where it is.
      await file.chmod(0o400);
      await file.sync();
      await file.close();
      return { path, sha256: hash.digest("hex"), bytes };
    } catch (error) {
      await file.close().catch(() => undefined);
      await this.discard({ path });
      throw error;
    }
  }

  /** A received file becomes the asset of its content; the same content is kept once. */
  keep(files: readonly ReceivedFile[]): void {
    if (!files.length) return;
    for (const file of files) renameSync(file.path, this.path(file.sha256));
    syncFolder(this.folder);
  }

  async discard(file: Pick<ReceivedFile, "path">): Promise<void> {
    await unlink(file.path).catch(() => undefined);
  }
}
