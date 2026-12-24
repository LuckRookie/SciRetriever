import { ReadProblem } from "../agent-arguments.js";
import { codeOf } from "../agent-tool.js";
import { args } from "../read/voice.js";

/** What one answer gives of a manuscript, in bytes. */
export const PAGE_BYTES = 12_000;

/**
 * Where an answer goes on: how far it came, and a code of what was asked and
 * of all that was given so far. Others write meanwhile: what they change
 * further on is read as it is by then, what they change before it is noticed.
 */
type Given = (position: number) => readonly string[];

export const moreFrom = (position: number, given: Given): string =>
  `还没有完。别的参数照原样，再加上 ${args({ more: `${position}.${codeOf(given(position))}` })} 接着读。`;

export function takeMore(more: string | undefined, given: Given): number {
  if (!more) return 0;
  const [, at, code] = /^(\d{1,9})\.([\da-f]{8})$/u.exec(more) ?? [];
  if (!code || codeOf(given(Number(at))) !== code)
    throw new ReadProblem(
      "接不上了：more 抄错了，别的参数和上次不同，或者读过的部分刚被人改过。去掉 more 从头读。",
    );
  return Number(at);
}

/** Of these items as many as go into an answer, one at least; the place after them. */
export function pageEnd(
  sizes: readonly number[],
  start: number,
  room = PAGE_BYTES,
): number {
  let end = start,
    size = 0;
  while (end < sizes.length && (end === start || size + sizes[end]! <= room))
    size += sizes[end++]!;
  return end;
}
