import type { Page, Route } from "playwright";

/**
 * The intake contract of product interface 2.4.2 as the service will have
 * it (backend task 20), stood in for in front of today's service until it
 * lands: `confirmation: "after-recognition"` and `folder_ids` on create, the
 * service confirming such a batch once recognition is done, `states` /
 * `needs_decision` on the batch list, and `file_items`, `recognition` and
 * `folder_ids` on every batch read (06 2.1.6). Remove once the service has
 * them.
 */
export interface IntakeStandIn {
  /** Each create request as the page sent it. */
  readonly created: Record<string, unknown>[];
  /** Batches created to be confirmed after recognition. */
  readonly afterRecognition: Set<string>;
  /** Preview requests the page made, by batch. */
  readonly previews: string[];
  /**
   * The recognition each batch's last preview answered; a test that stands
   * in for the preview itself sets it here.
   */
  readonly recognition: Map<string, Recognition>;
}
interface Recognition {
  state: string;
  recognized: number;
  total: number;
}
type Batch = Record<string, unknown>;
const body = (route: Route) =>
  JSON.parse(route.request().postData() ?? "{}") as {
    protocol_version: number;
    request: Record<string, unknown>;
  };
export async function standInIntakeContract(
  page: Page,
): Promise<IntakeStandIn> {
  const state: IntakeStandIn = {
    created: [],
    afterRecognition: new Set(),
    previews: [],
    recognition: new Map(),
  };
  const folders = new Map<string, string[]>(),
    files = new Map<string, number>();
  /** The batch with the three fields 06 2.1.6 adds. */
  const withFields = (batch: unknown): unknown => {
    if (!batch || typeof batch !== "object") return batch;
    const b = batch as Batch;
    if (typeof b.batch_id !== "string") return batch;
    const sent = files.get(b.batch_id) ?? 0;
    const open =
      b.state === "collecting" || b.state === "awaiting-confirmation";
    return {
      ...b,
      file_items: sent,
      recognition:
        sent > 0 && open
          ? (state.recognition.get(b.batch_id) ?? {
              state: "idle",
              recognized: 0,
              total: sent,
            })
          : null,
      folder_ids: folders.get(b.batch_id) ?? [],
    };
  };
  const pageWithFields = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    const v = value as { items?: unknown };
    return Array.isArray(v.items)
      ? { ...v, items: v.items.map(withFields) }
      : withFields(value);
  };
  await page.route(
    (url) =>
      /^\/api\/v1\/intake\/batches\/[^/]+\/file-items$/u.test(url.pathname),
    async (route) => {
      const id = new URL(route.request().url()).pathname.split("/")[5]!;
      files.set(id, (files.get(id) ?? 0) + 1);
      await route.fallback();
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/intake-batches",
    async (route) => {
      const response = await route.fetch();
      const value = (await response.json()) as { result?: unknown };
      await route.fulfill({
        response,
        json: { ...value, result: pageWithFields(value.result) },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/intake/batches",
    async (route) => {
      const sent = body(route);
      state.created.push(sent.request);
      const rest = { ...sent.request };
      const confirmation = rest.confirmation;
      delete rest.confirmation;
      delete rest.folder_ids;
      const response = await route.fetch({
        postData: JSON.stringify({ ...sent, request: rest }),
      });
      const value = (await response.json()) as {
        result?: { batch?: { batch_id?: string } };
      };
      const id = value.result?.batch?.batch_id;
      if (confirmation === "after-recognition" && id)
        state.afterRecognition.add(id);
      if (id && Array.isArray(sent.request.folder_ids))
        folders.set(id, sent.request.folder_ids as string[]);
      await route.fulfill({
        response,
        json: {
          ...value,
          result: { ...value.result, batch: withFields(value.result?.batch) },
        },
      });
    },
  );
  await page.route(
    (url) => /^\/api\/v1\/intake\/batches\/[^/]+\/preview$/u.test(url.pathname),
    async (route) => {
      const id = new URL(route.request().url()).pathname.split("/")[5]!;
      state.previews.push(id);
      const response = await route.fetch();
      const value = (await response.json()) as {
        result?: {
          batch?: { state?: string };
          recognition?: Recognition;
        };
      };
      if (value.result?.recognition)
        state.recognition.set(id, {
          state: String(value.result.recognition.state),
          recognized: Number(value.result.recognition.recognized ?? 0),
          total: Number(value.result.recognition.total ?? 0),
        });
      // The service confirms a batch of its own once recognition is done.
      if (
        state.afterRecognition.has(id) &&
        value.result?.recognition?.state === "done" &&
        value.result.batch?.state === "awaiting-confirmation"
      ) {
        const confirm = new URL(route.request().url());
        confirm.pathname = confirm.pathname.replace(/\/preview$/u, "/confirm");
        await route.fetch({
          url: confirm.href,
          postData: JSON.stringify({ protocol_version: 1, request: {} }),
        });
      }
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/intake/batches/list",
    async (route) => {
      const sent = body(route);
      const { states, needs_decision, ...rest } = sent.request;
      const response = await route.fetch({
        postData: JSON.stringify({ ...sent, request: rest }),
      });
      const value = (await response.json()) as {
        result: { items: Record<string, unknown>[] };
      };
      const wanted = Array.isArray(states) ? (states as string[]) : null;
      const items = value.result.items.filter((item) => {
        if (!wanted && !needs_decision) return true;
        const counts = item.counts as { pending_decision: number };
        return (
          (wanted?.includes(String(item.state)) ?? false) ||
          (needs_decision === true && counts.pending_decision > 0)
        );
      });
      await route.fulfill({
        response,
        json: {
          ...value,
          result: { ...value.result, items: items.map(withFields) },
        },
      });
    },
  );
  return state;
}
