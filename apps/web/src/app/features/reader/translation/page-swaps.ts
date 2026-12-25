/** Puts a finished picture on its page. */
type Show = () => void;
interface Swap {
  readonly key: string;
  /** What puts the new picture on; null when there is none after all. */
  readonly painted: Promise<Show | null>;
  paint(show: Show | null): void;
}
/**
 * Pages drawn already whose translation grew (ADR 0089): a page's new
 * picture and its new words go on together, so no line stands twice or is
 * missing in between.
 */
export function createPageSwaps() {
  const swaps = new Map<number, Swap>();
  const end = (n: number) => {
    swaps.get(n)?.paint(null);
    swaps.delete(n);
  };
  return {
    end,
    /** Page `n` goes from layout `from` to layout `to`; null: no such page. */
    turn(n: number, from: string | null, to: string | null) {
      if (!to) return end(n);
      if (!from || from === to || swaps.get(n)?.key === to) return;
      end(n);
      let paint: Swap["paint"] = () => {};
      const painted = new Promise<Show | null>((done) => (paint = done));
      swaps.set(n, { key: to, painted, paint });
    },
    /** The swap page `n` is in to layout `key`, if it is in one. */
    to: (n: number, key: string) =>
      swaps.get(n)?.key === key ? swaps.get(n)! : null,
    /** A picture is done: on at once, or with the words it waits for. */
    paint(n: number, key: string, show: Show) {
      const swap = swaps.get(n);
      if (swap?.key === key) swap.paint(show);
      else show();
    },
    done(n: number, swap: Swap) {
      if (swaps.get(n) === swap) swaps.delete(n);
    },
  };
}
