import { createHash } from "node:crypto";
import {
  link as hardlink,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  symlink,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArtifactRef } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";

import { openVerifiedFile, ProvenFiles } from "../src/storage/files/reader.js";
import {
  FileStagingError,
  createStaging,
} from "../src/storage/files/staging.js";

describe("immutable file staging", () => {
  it("writes, hashes, and bounds a private relative stage", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-staging-"));
    try {
      const stage = await createStaging(root, { maxBytes: 32 });
      expect(stage.reference).toMatch(/^\.staging\/stage-[0-9a-f-]+\.tmp$/u);
      await expect(
        stage.write(new TextEncoder().encode("staged bytes")),
      ).resolves.toBe(12);
      await stage.flush();
      await expect(stage.read()).resolves.toEqual(
        new TextEncoder().encode("staged bytes"),
      );
      await expect(stage.describe()).resolves.toMatchObject({ size: 12 });
      await expect(stage.describe()).resolves.toMatchObject({
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
      await stage.close();
      await expect(stage.close()).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an explicitly handed off stage until discard", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-staging-"));
    try {
      const stage = await createStaging(root);
      const reference = await stage.handoff();
      await stage.close();
      await expect(lstat(join(root, reference))).resolves.toMatchObject({
        nlink: 1,
      });
      await stage.discard();
      await expect(lstat(join(root, reference))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an oversized write and a symlinked staging directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-staging-"));
    const outside = await mkdtemp(
      join(tmpdir(), "sciretriever-staging-outside-"),
    );
    try {
      const stage = await createStaging(root, { maxBytes: 3 });
      await expect(stage.write(new Uint8Array(4))).rejects.toBeInstanceOf(
        FileStagingError,
      );
      await stage.close();
      await rm(join(root, ".staging"), { recursive: true, force: true });
      await symlink(outside, join(root, ".staging"));
      await expect(createStaging(root)).rejects.toBeInstanceOf(
        FileStagingError,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a staging directory replacement and cleans the original stage", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-staging-"));
    try {
      const stage = await createStaging(root);
      const name = stage.reference.split("/").at(-1)!;
      await stage.write(new TextEncoder().encode("bound"));
      await rename(join(root, ".staging"), join(root, ".staging-replaced"));
      await mkdir(join(root, ".staging"));
      await expect(
        stage.write(new TextEncoder().encode(" directory")),
      ).rejects.toBeInstanceOf(FileStagingError);
      await expect(stage.close()).rejects.toBeInstanceOf(FileStagingError);
      await expect(
        lstat(join(root, ".staging-replaced")),
      ).resolves.toMatchObject({ isDirectory: expect.any(Function) });
      await expect(
        lstat(join(root, ".staging-replaced", name)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(join(root, ".staging", name))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a hard-linked stage and preserves the competing directory entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-staging-"));
    try {
      const stage = await createStaging(root);
      const name = stage.reference.split("/").at(-1)!;
      const path = join(root, ".staging", name);
      const linked = join(root, ".staging", "linked.tmp");
      await stage.write(new TextEncoder().encode("linked"));
      await hardlink(path, linked);
      await expect(stage.read()).rejects.toBeInstanceOf(FileStagingError);
      await expect(stage.discard()).rejects.toBeInstanceOf(FileStagingError);
      await expect(lstat(linked)).resolves.toMatchObject({ nlink: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a file proven once in this process", () => {
  it("is hashed again only when it is another file or was written since", async () => {
    const root = await mkdtemp(join(tmpdir(), "sciretriever-proven-"));
    try {
      const path = join(root, "paper.pdf"),
        text = "the contents",
        ref = (contents: string) =>
          parseArtifactRef({
            sha256: createHash("sha256").update(contents).digest("hex"),
            byte_size: contents.length,
            media_type: "application/pdf",
          }),
        proven = new ProvenFiles(),
        read = async (contents: string) => {
          const scope = await openVerifiedFile(
            root,
            "paper.pdf",
            ref(contents),
            { proven },
          );
          return scope.useFile(async (file) =>
            Buffer.from(await file.readRange(0, file.size)).toString(),
          );
        };
      await writeFile(path, text);
      expect(await read(text)).toBe(text);
      // Taken for proven, wrong contents pass: nothing was hashed.
      const wrong = "other words.";
      proven.add(
        root,
        "paper.pdf",
        ref(wrong),
        await lstat(path, { bigint: true }),
      );
      expect(await read(wrong)).toBe(text);
      // As large and as old as before, but written since.
      const { atime, mtime } = await lstat(path);
      await new Promise((done) => setTimeout(done, 20));
      await writeFile(path, "THE CONTENTS");
      await utimes(path, atime, mtime);
      await expect(read(text)).rejects.toThrow();
      await expect(read(wrong)).rejects.toThrow();
      await writeFile(join(root, "new.pdf"), text);
      await rename(join(root, "new.pdf"), path);
      expect(await read(text)).toBe(text);
      // Also while it is read.
      const scope = await openVerifiedFile(root, "paper.pdf", ref(text), {
        proven,
      });
      await expect(
        scope.useFile(() => writeFile(path, "THE CONTENTS")),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
