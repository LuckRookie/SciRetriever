import type { Sha256 } from "./index.js";

export async function sha256(value: Uint8Array): Promise<Sha256> {
  // HTTP IP workbenches lack SubtleCrypto. Preserve the exact hash contract there.
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(
        await globalThis.crypto.subtle.digest(
          "SHA-256",
          value as unknown as BufferSource,
        ),
      )
    : await steppedSha256(value);
  return Array.from(digest, (item) => item.toString(16).padStart(2, "0")).join(
    "",
  ) as Sha256;
}
// The pure-JS hash of a 20 MB PDF is one long task on the page; 1 MB steps with
// a macrotask between them keep input and rendering responsive.
const STEP = 1 << 20;
async function steppedSha256(value: Uint8Array): Promise<Uint8Array> {
  const hash = (await import("@noble/hashes/sha2.js")).sha256.create();
  for (let start = 0; start < value.length; start += STEP) {
    if (start > 0) await new Promise((resolve) => setTimeout(resolve, 0));
    hash.update(value.subarray(start, start + STEP));
  }
  return hash.digest();
}
