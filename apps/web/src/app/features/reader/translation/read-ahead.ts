/** Pages asked for together; a page drawn is asked for alone. */
const WINDOW = 2;
/** Windows read at a time. */
const LANES = 2;
/** Pages read ahead of the reader at most, in a paper opened. */
const MOST = 80;

/**
 * Reads the layouts of the pages the reader has not come to, a window at a
 * time from the page last drawn on: the server makes a page when it is first
 * asked for, which a page scrolled to would wait for. Begun once.
 */
export function createReadAhead(pages: {
  /** The page last drawn. */
  from(): number;
  /** The paper's last page as far as known; 0 when nothing more is read. */
  last(): number;
  /** Page `n` is neither read nor asked for. */
  free(n: number): boolean;
  known(n: number): boolean;
  read(from: number, to: number): Promise<void>;
}) {
  /** After the page last drawn, else from the first. */
  const next = () => {
    const from = pages.from(),
      last = pages.last();
    for (let n = from; n <= Math.min(last, from + MOST); n++)
      if (pages.free(n)) return n;
    for (let n = 1; n < Math.min(from, last); n++) if (pages.free(n)) return n;
    return null;
  };
  const go = async () => {
    for (let read = 0; read < MOST / LANES; ) {
      const from = next();
      if (from === null) return;
      let to = from;
      while (to + 1 < from + WINDOW && pages.free(to + 1)) to++;
      read += to - from + 1;
      await pages.read(from, to);
      // Something is wrong there: left to the pages drawn, which say so.
      // (Past the paper's end nothing is: the ones before are next.)
      if (from <= pages.last() && !pages.known(from)) return;
    }
  };
  let begun = false;
  return () => {
    if (begun || !pages.last()) return;
    begun = true;
    for (let lane = 0; lane < LANES; lane++) void go();
  };
}
