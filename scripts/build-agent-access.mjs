// Builds the Agent access artifacts served by the workbench (ADR 0077):
// - skill.zip: the skill directory (skills/sciretriever/), its SKILL.md stamped
//   with a version made from the contents; skill.version.json names the same one
// - agent-guide.md: a single-document guide for Agents that read instructions directly
// - install.md & connection.py: unauthenticated setup instructions and helper script.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { zip } from "./build-browser-extension.mjs";

const repository = resolve(new URL("..", import.meta.url).pathname);
const skill = resolve(repository, "skills/sciretriever");
const output = resolve(repository, "apps/server/dist/agent-access");
/** The order a reader meets the skill in; anything else follows by name. */
const ORDER = [
  "SKILL.md",
  "import.md",
  "source-zotero.md",
  "use.md",
  "organize.md",
  "writing.md",
  "tasks.md",
  "recovery.md",
];

function headingSlug(title) {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/gu, "-");
}

function extractTitle(markdown, fallback) {
  const match = /^#\s+(.+)$/mu.exec(markdown);
  return match ? match[1].trim() : fallback;
}

function rewriteInternalLinks(markdown, anchorsByPath) {
  return markdown.replace(
    /\]\(([^)\s#]+\.md)(#[^)\s]+)?\)/gu,
    (full, target, hash = "") => {
      const normalized = target.replace(/^\.\//u, "");
      const anchor = anchorsByPath.get(normalized);
      if (!anchor) return full;
      return `](${hash || `#${anchor}`})`;
    },
  );
}

async function files(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const found = await Promise.all(
    entries
      .filter(
        (entry) =>
          // Hidden entries (.pytest_cache, .DS_Store, …) are local leftovers.
          !entry.name.startsWith(".") &&
          !["tests", "__pycache__"].includes(entry.name) &&
          !/\.py[co]$/u.test(entry.name),
      )
      .map((entry) => {
        if (entry.isSymbolicLink())
          throw new Error("Skill packages must not contain symbolic links");
        return entry.isDirectory()
          ? files(join(directory, entry.name))
          : [join(directory, entry.name)];
      }),
  );
  return found.flat();
}

/** The version as a line under the title of SKILL.md; connection.py reads it back. */
function stamped(entry, version) {
  if (entry.path !== "SKILL.md") return entry;
  const text = entry.bytes.toString("utf8");
  const marked = text.replace(/^# .+$/mu, `$&\n\nskill 版本：\`${version}\``);
  if (marked === text) throw new Error("SKILL.md has no title to stamp");
  return { ...entry, bytes: Buffer.from(marked, "utf8") };
}

export async function buildAgentAccess(source = skill, target = output) {
  const paths = (await files(source))
    .map((path) => relative(source, path).split("\\").join("/"))
    .sort(
      (a, b) =>
        (ORDER.indexOf(a) + 1 || ORDER.length + 1) -
          (ORDER.indexOf(b) + 1 || ORDER.length + 1) || a.localeCompare(b),
    );
  const entries = await Promise.all(
    paths.map(async (path) => ({
      name: `sciretriever/${path}`,
      path,
      bytes: await readFile(join(source, path)),
    })),
  );
  // One document: a table of contents followed by each Markdown page in order,
  // with relative links between skill pages rewritten to internal anchors.
  const rawPages = entries
    .filter((entry) => entry.path.endsWith(".md"))
    .map((entry) => {
      const body = entry.bytes
        .toString("utf8")
        .replace(/^---\n[\s\S]*?\n---\n+/u, "")
        .trim();
      const title = extractTitle(body, entry.path);
      return {
        path: entry.path,
        title,
        anchor: headingSlug(title),
        body,
      };
    });
  const anchorsByPath = new Map(
    rawPages.map((page) => [page.path, page.anchor]),
  );
  const toc = [
    "## 目录",
    "",
    ...rawPages.map(
      (page) => `- [${page.title}](#${page.anchor})（\`${page.path}\`）`,
    ),
  ].join("\n");
  const pages = rawPages.map((page) =>
    rewriteInternalLinks(page.body, anchorsByPath),
  );
  const instructions = [
    toc,
    ...pages,
    "完整的 skill（含 `scripts/` 下的连接、上传与导入程序）可以从 `GET <地址>/api/v1/intake/skill` 下载（使用 `Authorization: Bearer <Web 密钥>`，或运行 `python3 <connection.py> request GET /api/v1/intake/skill -o skill.zip`）。",
  ].join("\n\n---\n\n");
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "agent-guide.md"), `${instructions}\n`);
  const version = createHash("sha256")
    .update(zip(entries))
    .digest("hex")
    .slice(0, 8);
  await writeFile(
    join(target, "skill.zip"),
    zip(entries.map((entry) => stamped(entry, version))),
  );
  await writeFile(
    join(target, "skill.version.json"),
    `${JSON.stringify({ version })}\n`,
  );
  // The one install page for Agents (docs/agent/install.md) and the standalone
  // connection helper (skills/sciretriever/scripts/connection.py), served
  // without authentication at /agent/install.md and /agent/connection.py.
  await writeFile(
    join(target, "install.md"),
    await readFile(join(repository, "docs/agent/install.md")),
  );
  await writeFile(
    join(target, "connection.py"),
    await readFile(join(source, "scripts/connection.py")),
  );
  return target;
}

if (import.meta.url === `file://${process.argv[1]}`) await buildAgentAccess();
