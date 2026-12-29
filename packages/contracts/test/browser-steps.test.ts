import { expect, it } from "vitest";
import { browserFramePath, parseBrowserFrameRequest } from "../src/index.js";

const frame = "a".repeat(64);

it("names a picture only by ids that stay inside its directory", () => {
  expect(browserFramePath({ session_id: "browser-1", frame })).toBe(
    `/api/v1/query/browser-frames/browser-1/${frame}`,
  );
  for (const [session_id, name] of [
    ["..", frame],
    ["a/b", frame],
    ["a%2Fb", frame],
    ["", frame],
    ["browser-1", "..".padEnd(64, "a")],
    ["browser-1", `${frame}.jpg`],
    ["browser-1", frame.toUpperCase()],
  ])
    expect(() =>
      parseBrowserFrameRequest({ session_id, frame: name }),
    ).toThrow();
});
