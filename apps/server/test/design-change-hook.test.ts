import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

// The commit-msg hook (scripts/hooks/commit-msg): a web design change needs a
// changelog line or `Design-Change: none`. The end-to-end case commits in a
// throwaway repository; nothing touches this checkout's .git.
interface Hook {
  changelog: string;
  designChangeRefusal(staged: string[], message: string): string | null;
}
const hooks = new URL("../../../scripts/hooks/", import.meta.url);
const { changelog, designChangeRefusal: refusal } = (await import(
  new URL("design-change.mjs", hooks).href
)) as Hook;
const css = "apps/web/src/app/styles/tokens.css";

test("styles and the status colour map need the changelog or the trailer", () => {
  expect(refusal([css], "fix: x")).toContain("Design-Change: none");
  expect(refusal(["apps/web/src/app/components/status.ts"], "x")).toBeTruthy();
  expect(refusal([css, changelog], "fix: x")).toBeNull();
  expect(refusal([css], "fix: x\n\nDesign-Change: none\n")).toBeNull();
  expect(refusal([css], "fix: x\n\nDesign-Change: none, sort of")).toBeTruthy();
  expect(refusal([css], "say Design-Change: none inline")).toBeTruthy();
});

test("other files commit freely", () => {
  expect(refusal([], "x")).toBeNull();
  expect(refusal(["apps/web/src/app/App.tsx", "apps/web/x.css"], "x")).toBe(
    null,
  );
});

const root = mkdtempSync(join(tmpdir(), "design-change-hook-"));
afterAll(() => rmSync(root, { recursive: true }));

test("the installed hook refuses and lets through real commits", () => {
  const config = ["user.name=t", "user.email=t@t", "commit.gpgsign=false"];
  const git = (...args: string[]) =>
    spawnSync("git", [...config.flatMap((c) => ["-c", c]), ...args], {
      cwd: root,
      encoding: "utf8",
    });
  git("init", "-q");
  mkdirSync(join(root, "scripts/hooks"), { recursive: true });
  for (const name of ["commit-msg", "design-change.mjs"])
    writeFileSync(
      join(root, "scripts/hooks", name),
      readFileSync(new URL(name, hooks)),
      { mode: 0o755 },
    );
  git("config", "core.hooksPath", "scripts/hooks");
  mkdirSync(join(root, "apps/web/src/app/styles"), { recursive: true });
  writeFileSync(join(root, css), "a { color: red }\n");
  git("add", ".");
  const refused = git("commit", "-q", "-m", "style: red");
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain(changelog);
  const trailer = "style: red\n\nDesign-Change: none";
  expect(git("commit", "-q", "-m", trailer).status).toBe(0);
});
