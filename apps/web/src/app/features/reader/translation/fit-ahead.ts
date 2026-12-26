import type {
  FullTextPage,
  TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import { pageSets } from "./page-sets.js";
import { facesFor, fitPageSteps, type GroupFit } from "./typeset.js";

/** Pages tried ahead at most, in a paper opened. */
const MOST = 80;
/** Before a look again, while something else is done or a page is not in yet. */
const AGAIN_MS = 400;
/** Once the browser has nothing to do; until when it is thought to have nothing. */
const idle = () =>
  new Promise<number>((done) =>
    typeof requestIdleCallback === "function"
      ? requestIdleCallback(
          (left) => done(performance.now() + left.timeRemaining()),
          { timeout: 2000 },
        )
      : setTimeout(() => done(performance.now() + 5), 50),
  );
const wait = () => new Promise<void>((done) => setTimeout(done, AGAIN_MS));

interface Laid {
  readonly page: FullTextPage;
  readonly key: string;
  readonly layout: TranslatedPageLayoutPage;
}
/**
 * Finds the letter sizes of pages the reader has not come to (a quarter of
 * a second of measuring each), a step at a time while the browser is idle,
 * and keeps them in `fitted`: a page come to is set with them at once.
 */
export function fitAhead(
  fitted: Map<string, GroupFit[]>,
  /** Page `n`: null while there is other work, undefined when it is not in. */
  take: (n: number) => Laid | null | undefined,
) {
  /** By layout key and page: another version's pages are others. */
  const done = new Set<string>();
  let from = 1,
    going = false,
    stopped = false;
  /** One page; false when other work came in between, to begin it again. */
  const fit = async (n: number, { page, layout, key }: Laid) => {
    if (layout.status !== "ok") return true;
    const { sets, fitKey } = pageSets(n, page, layout, key);
    if (!sets.length || fitted.has(fitKey)) return true;
    if (!(await facesFor(sets))) return false;
    const steps = fitPageSteps(sets);
    for (;;) {
      const until = await idle();
      if (stopped || take(n) === null) {
        steps.return([]);
        return false;
      }
      do {
        const step = steps.next();
        if (!step.done) continue;
        fitted.set(fitKey, step.value);
        return true;
      } while (performance.now() < until - 8);
    }
  };
  /** The nearest page after the one in view, else before it; null: other work first. */
  const next = () => {
    for (let i = 0; i < MOST; i++)
      for (const n of [from + i, from - i]) {
        const laid = n > 0 ? take(n) : undefined;
        if (laid === null) return null;
        if (laid && !done.has(`${laid.key}:${n}`)) return { n, laid };
      }
    return null;
  };
  const run = async () => {
    going = true;
    // Pages not in after a while are not waited for: the next page set asks again.
    for (let missed = 0; missed < 40 && done.size < MOST && !stopped; ) {
      await idle();
      const found = next();
      if (found && (await fit(found.n, found.laid).catch(() => true))) {
        done.add(`${found.laid.key}:${found.n}`);
        missed = 0;
      } else {
        missed++;
        await wait();
      }
    }
    going = false;
  };
  return {
    /** Page `n` is set: the ones around it next. */
    go(n: number) {
      from = n;
      if (!going && !stopped) void run();
    },
    stop() {
      stopped = true;
    },
  };
}
