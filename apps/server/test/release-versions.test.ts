import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { serverInfo } from "../src/mcp/server-info.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));

test("every workspace package carries one version, and the MCP server reports it", () => {
  const manifests = ["apps", "packages"]
    .flatMap((top) => readdirSync(join(root, top)).map((d) => join(top, d)))
    .filter((dir) => existsSync(join(root, dir, "package.json")));
  const versions = Object.fromEntries(
    manifests.map((dir) => [
      dir,
      (
        JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
          version: string;
        }
      ).version,
    ]),
  );
  expect(manifests.length).toBeGreaterThanOrEqual(4);
  expect(new Set(Object.values(versions)), JSON.stringify(versions)).toEqual(
    new Set([versions["apps/server"]]),
  );
  expect(serverInfo.version).toBe(versions["apps/server"]);
});
