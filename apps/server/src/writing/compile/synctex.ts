import type { WritingPdfBox } from "@sciretriever/contracts";
import { manuscriptPath } from "./paths.js";
import { runInSandbox } from "./sandbox.js";

const TIMEOUT_MS = 20_000;
/** SyncTeX looks for `out.synctex.gz` beside this name; the PDF is not read. */
const OUTPUT = "/s/out.pdf";
const mounts = (synctex: string) => [
  { host: synctex, at: "/s/out.synctex.gz" },
];

// SyncTeX knows a file by the name TeX opened it with (`/w/./a.tex`,
// `/w/paper/../fig/b.tex`), so the one that means `$1` is looked up first.
const VIEW = `zcat ${OUTPUT.replace(".pdf", ".synctex.gz")} | sed -n 's/^Input:[0-9]*://p' | grep '^/w/' | sort -u |
while IFS= read -r name; do
  [ "$(realpath -ms -- "$name")" = "/w/$1" ] || continue
  synctex view -i "$2:0:$name" -o ${OUTPUT}
  break
done`;

/** Where a line of the source is in the PDF: the boxes TeX made from it. */
export async function sourceToPdf(
  synctex: string,
  file: string,
  line: number,
): Promise<readonly WritingPdfBox[]> {
  const { stdout } = await runInSandbox({
    script: VIEW,
    args: [file, String(line)],
    mounts: mounts(synctex),
    outputs: [],
    timeoutMs: TIMEOUT_MS,
  });
  return parseBoxes(stdout);
}

/** The line of the manuscript under a point of a page; null when there is none. */
export async function pdfToSource(
  synctex: string,
  page: number,
  x: number,
  y: number,
): Promise<{ file: string; line: number } | null> {
  const { stdout } = await runInSandbox({
    script: `synctex edit -o "$1:$2:$3:${OUTPUT}"`,
    args: [page, x, y].map(String),
    mounts: mounts(synctex),
    outputs: [],
    timeoutMs: TIMEOUT_MS,
  });
  return parsePlace(stdout);
}

/** SyncTeX gives a box by its bottom left (`h`, `v`), from the page's top left. */
export function parseBoxes(output: string): readonly WritingPdfBox[] {
  const boxes = new Map<string, WritingPdfBox>();
  for (const record of output.split(/^Page:/mu).slice(1)) {
    const value = (name: string) =>
      Number(new RegExp(`^${name}:(\\S+)$`, "mu").exec(record)?.[1]);
    const height = value("H"),
      box = {
        page: Number.parseInt(record, 10),
        x: value("h"),
        y: value("v") - height,
        width: value("W"),
        height,
      };
    if (Object.values(box).every(Number.isFinite))
      boxes.set(JSON.stringify(box), box);
  }
  return [...boxes.values()];
}

export function parsePlace(
  output: string,
): { file: string; line: number } | null {
  const input = /^Input:(.+)$/mu.exec(output)?.[1],
    line = Number(/^Line:(\d+)$/mu.exec(output)?.[1]);
  if (!input || !(line > 0)) return null;
  const file = manuscriptPath(input);
  return file === null ? null : { file, line };
}
