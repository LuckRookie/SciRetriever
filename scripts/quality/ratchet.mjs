// Ratchet gates (HARNESS §5.5): the code may get better, never worse.
//   pnpm ratchet            check the tree against the baseline (read-only)
//   pnpm ratchet --update   tighten the baseline; refused while anything is worse
//   pnpm ratchet --loosen   accept the current tree, worse items included
//                           (only with the Owner's consent, reason in the commit)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { clippedText, clippedTextRemedy, isStyled } from "./clipped-text.mjs";
import {
  ALGORITHM,
  baselineOf,
  compare,
  isCode,
  measure,
} from "./ratchet-core.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const baselinePath = join(root, "scripts/quality/ratchet-baseline.json");
const say = (line) => process.stdout.write(`${line}\n`);
const warn = (line) => process.stderr.write(`${line}\n`);
const git = (args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });

// Tracked files and new ones not ignored: a file about to be added counts.
const listed = git([
  "ls-files",
  "-z",
  "--cached",
  "--others",
  "--exclude-standard",
  "--",
  "apps",
  "packages",
  "scripts",
])
  .split("\0")
  .filter((file) => file && existsSync(join(root, file)));
const read = (wanted) =>
  new Map(
    listed
      .filter(wanted)
      .map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
const files = read(isCode);

// Merge-conflict lines (a lone “=======” is a Markdown heading, not one):
// only the place and the kind are printed.
function conflictMarkers() {
  let output = "";
  try {
    output = git([
      "grep",
      "--untracked",
      "-nIE",
      "^(<<<<<<<|>>>>>>>|\\|\\|\\|\\|\\|\\|\\|)( |$)",
    ]);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [path, number, text] = line.split(/:(\d+):/);
      return `${path}:${number} (${text.slice(0, 7)})`;
    });
}

const started = Date.now();
const current = measure(files, {
  entries: ["packages/contracts/src/index.ts", "apps/server/src/index.ts"],
  packages: {
    "@sciretriever/contracts": "packages/contracts/src/index.ts",
    "@sciretriever/server": "apps/server/src/index.ts",
  },
});
const markers = conflictMarkers();
const seconds = ((Date.now() - started) / 1000).toFixed(1);
const write = () => {
  const temporary = `${baselinePath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(baselineOf(current), null, 2)}\n`);
  renameSync(temporary, baselinePath);
  say(`ratchet: baseline written (${relative(root, baselinePath)})`);
};

const loosen = process.argv.includes("--loosen");
if (markers.length) {
  warn(`ratchet: merge-conflict lines (${seconds}s)`);
  for (const line of markers) warn(`  ${line}`);
  process.exit(1);
}
const clipped = clippedText(read(isStyled));
if (clipped.length) {
  warn(`ratchet: an ellipsis that also cuts above and below (${seconds}s)`);
  for (const line of clipped) warn(`  ${line}`);
  warn(`  ${clippedTextRemedy}`);
  process.exit(1);
}
const baseline = existsSync(baselinePath)
  ? JSON.parse(readFileSync(baselinePath, "utf8"))
  : null;
if (!baseline || baseline.algorithm !== ALGORITHM) {
  if (loosen) {
    write();
    process.exit(0);
  }
  warn(
    `ratchet: no baseline measured by algorithm ${ALGORITHM}; ` +
      "measure with --loosen and review the difference",
  );
  process.exit(1);
}
const { worse, better, moved } = compare(baseline, current);
for (const line of moved) say(`ratchet: moved, not worse: ${line}`);

if (worse.length) {
  warn(`ratchet: ${worse.length} worse than the baseline (${seconds}s)`);
  for (const line of worse) warn(`  ${line}`);
  if (worse.some((line) => line.startsWith("repeated"))) {
    const changed = new Set(
      git(["status", "--porcelain", "--untracked-files=all"])
        .split("\n")
        .map((line) => line.slice(3))
        .filter(Boolean),
    );
    for (const block of current.repeatedBlocks.filter(({ file }) =>
      changed.has(file),
    ))
      warn(
        `  repeated: ${block.file}:${block.from}-${block.to} (first at ${block.first})`,
      );
  }
  if (!loosen) process.exit(1);
}
if (process.argv.includes("--update") || loosen) {
  write();
  process.exit(0);
}
say(
  `ratchet: no worse than the baseline (${seconds}s)` +
    (better.length
      ? `; ${better.length} better, \`pnpm ratchet --update\` tightens the baseline`
      : ""),
);
