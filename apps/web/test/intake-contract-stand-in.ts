import type { Page, Route } from "playwright";

/**
 * The intake contract of product interface 2.4.2 as the service will have
 * it (backend task 20), stood in for in front of today's service until it
 * lands: `confirmation: "after-recognition"` and `folder_ids` on create, the
 * service confirming such a batch once recognition is done, and `states` /
 * `needs_decision` on the batch list. Remove once the service has them.
 */
export interface IntakeStandIn {
  /** Each create request as the page sent it. */
  readonly created: Record<string, unknown>[];
  /** Batches created to be confirmed after recognition. */
  readonly afterRecognition: Set<string>;
  /** Preview requests the page made, by batch. */
  readonly previews: string[];
}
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
  };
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
      await route.fulfill({ response, json: value });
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
          recognition?: { state?: string };
        };
      };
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
        json: { ...value, result: { ...value.result, items } },
      });
    },
  );
  return state;
}
