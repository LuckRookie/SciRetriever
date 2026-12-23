import {
  WRITING_LIMITS,
  WRITING_TEXT_EXTENSIONS,
  writingPath,
  type WritingImportResult,
} from "@sciretriever/contracts";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import type { AssetFiles, ReceivedFile } from "./assets.js";
import { decodeText, type FileContent } from "./document.js";
import { WritingError } from "./errors.js";
import { mainFile } from "./latex.js";
import { pathTaken } from "./paths.js";
import { ZipReader, type ZipEntry } from "./zip-read.js";

export const isTextPath = (path: string): boolean =>
  (WRITING_TEXT_EXTENSIONS as readonly string[]).includes(
    /\.([^./]+)$/u.exec(path)?.[1]?.toLowerCase() ?? "",
  );

/** What LaTeX leaves beside a `.tex` of the same name; a `.pdf` may be a figure. */
const PRODUCT =
  /\.(?:aux|log|out|toc|lof|lot|fls|fdb_latexmk|blg|bcf|run\.xml|nav|snm|vrb|xdv|dvi|synctex(?:\.gz)?)$/iu;

type Skipped = WritingImportResult["skipped"][number];
interface Chosen {
  readonly path: string;
  readonly entry: ZipEntry;
}

/** What of an archive is a manuscript; the rest is left out, each with its reason. */
function choose(entries: readonly ZipEntry[]): {
  readonly chosen: readonly Chosen[];
  readonly skipped: Skipped[];
} {
  const names = new Set(entries.map((entry) => entry.name));
  const hasBib = entries.some((entry) => /\.bib$/iu.test(entry.name));
  const isProduct = (name: string) => {
    // Without a `.bib` the `.bbl` is the bibliography itself.
    const ending = PRODUCT.exec(name) ?? (hasBib && /\.bbl$/iu.exec(name));
    return ending && names.has(`${name.slice(0, ending.index)}.tex`);
  };
  const chosen: Chosen[] = [];
  const skipped: Skipped[] = [];
  for (const entry of entries) {
    const { name } = entry;
    if (name.endsWith("/")) continue;
    const path = writingPath(name);
    const reason = entry.link
      ? "link"
      : name.split("/").some((part) => /^\.(?!\.?$)/u.test(part))
        ? "hidden"
        : path === null
          ? "unsafe-path"
          : isProduct(name)
            ? "build-product"
            : null;
    if (reason) skipped.push({ path: name, reason });
    else chosen.push({ path: path!, entry });
  }
  return { chosen, skipped };
}

interface ImportedFiles {
  readonly files: readonly {
    readonly path: string;
    readonly content: FileContent;
  }[];
  readonly received: readonly ReceivedFile[];
  readonly skipped: readonly Skipped[];
}

const limitOf = (path: string): number =>
  isTextPath(path) ? WRITING_LIMITS.text_bytes : WRITING_LIMITS.asset_bytes;

/** By what the archive declares, before it is unpacked. */
function withinLimits(items: readonly Chosen[]): void {
  if (
    items.length > WRITING_LIMITS.files ||
    items.some((item) => item.entry.bytes > limitOf(item.path)) ||
    items.reduce((sum, item) => sum + item.entry.bytes, 0) >
      WRITING_LIMITS.manuscript_bytes
  )
    throw new WritingError("writing-too-large");
}

/** Unpacks an archive; when any of it is refused, nothing of it is left. */
export async function readArchive(
  path: string,
  assets: AssetFiles,
): Promise<ImportedFiles> {
  const zip = await ZipReader.open(path);
  const received: ReceivedFile[] = [];
  try {
    const { chosen, skipped } = choose(zip.entries);
    const names = new Set(chosen.map((item) => item.path));
    // A PDF beside its `.tex`: of the main file what it was compiled to, of
    // another a figure. Which is the main file only the texts tell.
    const besideTex = chosen.filter(
      ({ path }) =>
        /\.pdf$/iu.test(path) && names.has(path.replace(/\.pdf$/iu, ".tex")),
    );
    const rest = chosen.filter((item) => !besideTex.includes(item));
    withinLimits(rest);
    const paths = new Set<string>();
    const files: { path: string; content: FileContent }[] = [];
    const take = async (item: Chosen) => {
      if (pathTaken(paths, item.path))
        throw new WritingError("writing-path-taken");
      paths.add(item.path);
      let content = zip.read(item.entry);
      if (isTextPath(item.path)) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of content) chunks.push(chunk);
        const text = decodeText(Buffer.concat(chunks));
        if (text !== null) {
          files.push({ path: item.path, content: { kind: "text", text } });
          return;
        }
        content = zip.read(item.entry);
      }
      const file = await assets.receive(content, limitOf(item.path));
      received.push(file);
      const { sha256, bytes } = file;
      files.push({
        path: item.path,
        content: { kind: "asset", sha256, bytes },
      });
    };
    for (const item of rest) await take(item);
    const main = mainFile(
      files
        .flatMap(({ path, content }) =>
          content.kind === "text" ? [{ file_id: path, path, ...content }] : [],
        )
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
      null,
    );
    const figures: Chosen[] = [];
    for (const item of besideTex)
      if (item.path.replace(/\.pdf$/iu, ".tex") === main?.path)
        skipped.push({ path: item.entry.name, reason: "build-product" });
      else figures.push(item);
    withinLimits([...rest, ...figures]);
    for (const item of figures) await take(item);
    return { files, received, skipped };
  } catch (error) {
    for (const file of received) await assets.discard(file);
    throw error;
  } finally {
    await zip.close();
  }
}

/** A zip as it is made. `write` answers when it can take more. */
export async function writeArchive(
  files: readonly {
    readonly path: string;
    readonly content: string | AsyncIterable<Uint8Array>;
  }[],
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  let taken: Promise<void> = Promise.resolve();
  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      fail(error);
      return;
    }
    taken = taken.then(() => write(chunk));
    taken.catch(fail);
    if (final) taken.then(finish, fail);
  });
  void done.catch(() => undefined);
  for (const file of files) {
    if (typeof file.content === "string") {
      const entry = new ZipDeflate(file.path);
      zip.add(entry);
      entry.push(Buffer.from(file.content), true);
      continue;
    }
    // Figures are compressed already.
    const entry = new ZipPassThrough(file.path);
    zip.add(entry);
    for await (const chunk of file.content) {
      entry.push(chunk);
      await taken;
    }
    entry.push(new Uint8Array(0), true);
  }
  zip.end();
  await done;
}
