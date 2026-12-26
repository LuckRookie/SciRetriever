import { describe, expect, it } from "vitest";
import { createReadAhead } from "../src/app/features/reader/translation/read-ahead.js";

/** A paper of `total` pages whose layouts are read; `broken` ones never come. */
function paper(total: number, from: number, broken: readonly number[] = []) {
  const known = new Set<number>(),
    asked = new Set<number>(),
    reads: string[] = [];
  let last = Infinity,
    at = 0,
    most = 0;
  const begin = createReadAhead({
    from: () => from,
    last: () => last,
    free: (n) => n <= last && !asked.has(n),
    known: (n) => known.has(n),
    async read(a, b) {
      reads.push(`${a}-${b}`);
      most = Math.max(most, ++at);
      for (let n = a; n <= b; n++) asked.add(n);
      await new Promise((done) => setTimeout(done, 1));
      for (let n = a; n <= Math.min(b, total); n++)
        if (!broken.includes(n)) known.add(n);
      if (b > total) last = total;
      at--;
    },
  });
  return { begin, known, reads, most: () => most };
}
const settled = () => new Promise((done) => setTimeout(done, 300));

describe("reading the translated pages' layouts ahead (spec 9.10 “按页生成”)", () => {
  it("goes on from the page last drawn, then takes the ones before it, each once, two windows at a time", async () => {
    const { begin, known, reads, most } = paper(11, 6);
    begin();
    begin();
    await settled();
    expect(reads[0]).toBe("6-7");
    expect([...known].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 11 }, (_, i) => i + 1),
    );
    expect(new Set(reads).size).toBe(reads.length);
    expect(most()).toBe(2);
  });
  it("stops at a page that cannot be read, and after eighty pages of a long paper", async () => {
    const failing = paper(40, 1, [1, 3]);
    failing.begin();
    await settled();
    expect(failing.reads).toEqual(["1-2", "3-4"]);
    const long = paper(500, 1);
    long.begin();
    await settled();
    expect(Math.max(...long.known)).toBe(80);
  });
});
