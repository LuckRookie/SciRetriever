import { describe, expect, it } from "vitest";
import {
  extractRemoteError,
  extractRemoteErrorFromBytes,
} from "../src/agents/remote-error.js";

describe("remote-error redaction and truncation", () => {
  it("redacts secrets split by zero-width format characters, caller credentials, Bearer tokens, and sk-/sra_ prefixes", () => {
    const callerSecret = "custom-caller-token-42";
    const payload = {
      type: "error",
      error: {
        type: "permission_error",
        message:
          "bad sk-ant-a\u200bpi03-1234567890, custom-cal\u200bler-token-42, sra_agent12345678, Bearer tok\u200ben_abc",
      },
    };
    const result = extractRemoteError(payload, [callerSecret]);
    expect(result).toEqual({
      remote_error_type: "permission_error",
      remote_error_message:
        "bad [redacted], [redacted], [redacted], [redacted]",
    });
    expect(result.remote_error_message).not.toContain("pi03");
    expect(result.remote_error_message).not.toContain("custom-caller");
    expect(result.remote_error_message).not.toContain("token_abc");
    expect(result.remote_error_message).not.toContain("agent12345678");

    const withEmbeddedCf = extractRemoteError(
      { error: { message: "leaked a\u200bbcd123" } },
      ["a\u200bbcd123"],
    );
    expect(withEmbeddedCf.remote_error_message).toBe("leaked [redacted]");
  });

  it("replaces control characters with spaces and truncates by code points without splitting emoji surrogate pairs", () => {
    const message = `${"a".repeat(238)}😀${"b".repeat(10)}`;
    const result = extractRemoteError(
      { error: { type: "permission_error", message } },
      [],
    );
    expect(result.remote_error_message).toBe(`${"a".repeat(238)}😀…`);
    expect(Array.from(result.remote_error_message!)).toHaveLength(240);
    expect(
      Array.from(result.remote_error_message!).some((ch) => {
        const cp = ch.codePointAt(0)!;
        return cp >= 0xd800 && cp <= 0xdfff;
      }),
    ).toBe(false);

    const control = extractRemoteErrorFromBytes(
      new TextEncoder().encode(
        JSON.stringify({
          error: { message: "line1\n\tline2\r\nline3" },
        }),
      ),
    );
    expect(control.remote_error_message).toBe("line1 line2 line3");
  });

  it("omits remote_error_message when secrets are not supplied (SSE embedded error path)", () => {
    const result = extractRemoteError({
      type: "error",
      error: {
        type: "permission_error",
        code: "forbidden",
        message: "sk-leaked-in-stream-12345678",
      },
    });
    expect(result).toEqual({
      remote_error_type: "permission_error",
      remote_error_code: "forbidden",
    });
    expect(result).not.toHaveProperty("remote_error_message");
  });
});
