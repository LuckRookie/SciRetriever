import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../src/app/data/api.js";
import { errorMessage } from "../src/app/strings.js";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("ApiClient library-restarting auto-retry", () => {
  const originalLocation = globalThis.location;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: {
        origin: "http://127.0.0.1:4174",
        pathname: "/",
        search: "",
        replace: vi.fn(),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalLocation === undefined) {
      delete (globalThis as { location?: unknown }).location;
    } else {
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("retries once after Retry-After when receiving 503 library-restarting", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { code: "library-restarting" },
          { "Retry-After": "2" },
        ),
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const api = new ApiClient();
    const pending = api.read("/api/workspace");

    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops after one retry and surfaces the library-restarting message", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { code: "library-restarting" },
          { "Retry-After": "1" },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { code: "library-restarting" },
          { "Retry-After": "1" },
        ),
      );

    const api = new ApiClient();
    const pending = api.read("/api/workspace").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("library-restarting");
    expect((error as ApiError).kind).toBe("retryable");
    expect(errorMessage(error)).toBe("文献库正在重启，稍后自动重试。");
  });

  it("sends a configuration save again when the save before it is being applied, and no other request", async () => {
    const busy = { code: "configuration-apply-busy" };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse(409, busy))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))
      .mockResolvedValueOnce(jsonResponse(409, busy));

    const api = new ApiClient();
    const saving = api.request("/api/configuration/publish-json", {});
    await vi.advanceTimersByTimeAsync(3000);
    expect(await saving).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const error = await api
      .request("/api/tasks", {})
      .catch((cause: unknown) => cause);
    expect((error as ApiError).code).toBe("configuration-apply-busy");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not auto-retry on 503 library-unavailable and keeps its wording", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(503, { code: "library-unavailable" }),
      );

    const api = new ApiClient();
    const error = await api
      .read("/api/workspace")
      .catch((caught: unknown) => caught);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("library-unavailable");
    expect(errorMessage(error)).toBe("文献库暂时不可用，请检查服务状态。");
  });

  it("aborts cleanly during the Retry-After delay without issuing a second request", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { code: "library-restarting" },
          { "Retry-After": "5" },
        ),
      );

    const api = new ApiClient();
    const controller = new AbortController();
    const pending = api
      .read("/api/workspace", controller.signal)
      .catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const error = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });
});
