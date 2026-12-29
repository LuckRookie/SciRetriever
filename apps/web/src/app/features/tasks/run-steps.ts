import { rows } from "../../data/archive.js";
import {
  canonicalStep,
  liveName,
  type LiveStep,
} from "../../data/live-steps.js";
import { record, type JsonRecord } from "../../data/wire.js";

/**
 * The steps every full text goes through, in their order; the points, the
 * translation and its alignment come only where the task asks for them, and
 * its run then lists them from the start.
 */
const STEPS = [
  "parse",
  "arrange",
  "proofread",
  "render",
  "metadata",
  "references",
  "tags",
];
const UNDONE = ["pending", "running", "failed"];

/**
 * Where a paper at work is, from its row of `task-run`: the steps running now
 * with the pages they have done, and the steps still to come.
 */
export function stepsNow(item: JsonRecord): {
  readonly live: ReadonlyMap<string, LiveStep>;
  readonly coming: readonly string[];
} {
  const ran = rows(item, "steps"),
    saved = item.archive
      ? rows(record(item.archive, "archive steps"), "steps")
      : [];
  const live = new Map<string, LiveStep>();
  for (const { step: name, status, asset_id, updated_at } of ran) {
    if (status !== "running") continue;
    const step = canonicalStep(name),
      kept = saved.find(
        (one) => canonicalStep(one.step) === step && one.asset_id === asset_id,
      );
    const pages = kept?.pages ? record(kept.pages, "pages") : null,
      // A running step is saved once, as it begins.
      since = Date.parse(String(updated_at));
    live.set(step, {
      name: liveName(step),
      pages:
        pages && Number(pages.required) > 0
          ? { done: Number(pages.accepted), total: Number(pages.required) }
          : null,
      since: Number.isNaN(since) ? null : since,
    });
  }
  const begun = new Set(
    ran
      .filter(({ status }) => status !== "pending")
      .map(({ step }) => canonicalStep(step)),
  );
  const done = new Set(
    saved
      .filter(({ status }) => !UNDONE.includes(String(status)))
      .map(({ step }) => canonicalStep(step)),
  );
  const wanted = item.archive
    ? [...STEPS, ...ran.map(({ step }) => canonicalStep(step))]
    : [];
  return {
    live,
    coming: [...new Set(wanted)].filter(
      (step) => !begun.has(step) && !done.has(step),
    ),
  };
}
