interface CapturedMarkWrite {
  readonly operation: string;
  readonly request: Record<string, unknown>;
}

export interface MarkWriteRequest {
  readonly url: () => string;
  readonly postDataJSON: () => unknown;
}

interface MarkWritePage {
  on(event: "request", listener: (request: MarkWriteRequest) => void): unknown;
  off(event: "request", listener: (request: MarkWriteRequest) => void): unknown;
}

interface MarkWriteObserver {
  readonly sent: readonly CapturedMarkWrite[];
  readonly stop: () => void;
}

/**
 * Observe non-list maintenance mark write requests issued by one page.
 * Each call owns an independent buffer and listener; call `stop()` in `finally`
 * so the listener is unbound before the next case runs.
 */
export function observeMarkWrites(page: MarkWritePage): MarkWriteObserver {
  const sent: CapturedMarkWrite[] = [];
  const onRequest = (request: MarkWriteRequest) => {
    if (!request.url().includes("/api/v1/maintenance/marks")) return;
    const body = (
      request.postDataJSON() as {
        request?: { operation?: string; request?: Record<string, unknown> };
      } | null
    )?.request;
    if (body?.operation && body.operation !== "list")
      sent.push({ operation: body.operation, request: body.request ?? {} });
  };
  page.on("request", onRequest);
  return {
    sent,
    stop: () => {
      page.off("request", onRequest);
    },
  };
}
