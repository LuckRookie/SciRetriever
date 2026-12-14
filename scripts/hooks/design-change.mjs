// Called by the commit-msg hook: a visible web design change carries a line in
// the web design changelog in the same commit (docs/architecture/web/README.md,
// "改设计时"). Styles and the state-to-colour map count as design.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const changelog = "docs/architecture/web/changelog.md";
const design = [
  /^apps\/web\/src\/.+\.css$/,
  /^apps\/web\/src\/app\/components\/status\.ts$/,
];

/** The refusal for these staged paths and commit message, or null to commit. */
export function designChangeRefusal(staged, message) {
  const touched = staged.filter((path) => design.some((p) => p.test(path)));
  if (!touched.length || staged.includes(changelog)) return null;
  if (/^Design-Change:[ \t]*none[ \t]*$/im.test(message)) return null;
  return [
    `改了网页设计（${touched.join("、")}），但没有暂存 ${changelog}。`,
    "二选一：在改动记录里加一行并暂存；或仅恢复既定行为、不影响外观时，",
    "在提交信息里单独写一行 `Design-Change: none`。",
  ].join("\n");
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"])
    .toString()
    .split("\0")
    .filter(Boolean);
  const refusal = designChangeRefusal(
    staged,
    readFileSync(process.argv[2], "utf8"),
  );
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    process.exitCode = 1;
  }
}
