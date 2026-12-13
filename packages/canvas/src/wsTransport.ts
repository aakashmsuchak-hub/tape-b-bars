/**
 * Browser WebSocket and HTTP history transport adapters for `@tape-b-bars/core`.
 *
 * Implements `FeedSocketFactory` over `WebSocket` and `HistoryPageRequester`
 * over `fetch` + `AbortController`.
 */
import type {
  FeedSocketFactory,
  HistoryPageRequester,
  HistoryRequestParams,
  HistoryResponse,
} from "@tape-b-bars/core";

const DEFAULT_CLOSE_CODE = 1006;
const WS_CLOSING_FALLBACK = 2;
const WS_CLOSED_FALLBACK = 3;

function extractSocketError(event: unknown): string {
  if (typeof event === "string" && event.length > 0) return event;
  if (event instanceof Error && event.message.length > 0) return event.message;
  if (typeof event === "object" && event !== null) {
    const maybeMessage = (event as { readonly message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.length > 0) return maybeMessage;
    const maybeError = (event as { readonly error?: unknown }).error;
    if (maybeError instanceof Error && maybeError.message.length > 0) return maybeError.message;
    if (typeof maybeError === "string" && maybeError.length > 0) return maybeError;
  }
  return "WebSocket error";
}

/**
 * Create a `FeedSocketFactory` backed by a browser-compatible `WebSocket` constructor.
 * Defaults to the global `WebSocket` when `WebSocketCtor` is omitted.
 */
export function createBrowserSocketFactory(WebSocketCtor?: typeof WebSocket): FeedSocketFactory {
  return (url, handlers) => {
    const Ctor = WebSocketCtor ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    if (Ctor === undefined) {
      throw new Error("WebSocket constructor is unavailable in this environment");
    }

    const ws = new Ctor(url);
    const closingState = typeof Ctor.CLOSING === "number" ? Ctor.CLOSING : WS_CLOSING_FALLBACK;
    const closedState = typeof Ctor.CLOSED === "number" ? Ctor.CLOSED : WS_CLOSED_FALLBACK;
    let closed = false;

    const detachHandlers = (): void => {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
    };

    ws.onopen = () => {
      if (closed) return;
      handlers.onOpen();
    };

    ws.onmessage = (event: MessageEvent) => {
      if (closed) return;
      if (typeof event?.data === "string") {
        handlers.onMessage(event.data);
      }
    };

    ws.onclose = (event: CloseEvent) => {
      if (closed) return;
      closed = true;
      detachHandlers();
      const code =
        typeof event?.code === "number" && Number.isFinite(event.code) ? event.code : DEFAULT_CLOSE_CODE;
      handlers.onClose(code);
    };

    ws.onerror = (event: Event) => {
      if (closed) return;
      handlers.onError(extractSocketError(event));
    };

    return {
      send(data: string): void {
        if (closed) return;
        const state = ws.readyState;
        if (state === closingState || state === closedState) return;
        try {
          ws.send(data);
        } catch {
          // Ignore send failures when socket transitions to closing/closed.
        }
      },

      close(): void {
        if (closed) return;
        closed = true;
        detachHandlers();
        const state = ws.readyState;
        if (state === closingState || state === closedState) return;
        try {
          ws.close();
        } catch {
          // Ignore close errors if the socket is already closing or closed.
        }
      },
    };
  };
}

/**
 * Build a history endpoint URL with `sym`, `tf`, `from`, `to`, and `limit`
 * query parameters for both relative paths (`/v1/history`) and absolute URLs.
 */
export function buildHistoryUrl(historyUrl: string, params: HistoryRequestParams): string {
  const applyParams = (searchParams: URLSearchParams): void => {
    searchParams.set("sym", params.sym);
    searchParams.set("tf", params.tf);
    searchParams.set("from", String(params.from));
    searchParams.set("to", String(params.to));
    searchParams.set("limit", String(params.limit));
  };

  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(historyUrl)) {
    const parsed = new URL(historyUrl);
    applyParams(parsed.searchParams);
    return parsed.toString();
  }

  const hashIdx = historyUrl.indexOf("#");
  const basePart = hashIdx >= 0 ? historyUrl.slice(0, hashIdx) : historyUrl;
  const hashPart = hashIdx >= 0 ? historyUrl.slice(hashIdx) : "";
  const queryIdx = basePart.indexOf("?");
  const pathPart = queryIdx >= 0 ? basePart.slice(0, queryIdx) : basePart;
  const existingQuery = queryIdx >= 0 ? basePart.slice(queryIdx + 1) : "";
  const searchParams = new URLSearchParams(existingQuery);
  applyParams(searchParams);
  return `${pathPart}?${searchParams.toString()}${hashPart}`;
}

function invokeGlobalFetch(url: string, init: RequestInit): Promise<Response> {
  if (typeof fetch !== "function") {
    return Promise.reject(new Error("fetch is unavailable in this environment"));
  }
  return fetch(url, init);
}

/**
 * Create a `HistoryPageRequester` backed by `fetch` and `AbortController`.
 */
export function createBrowserHistoryRequester(
  historyUrl: string,
  fetchImpl?: typeof fetch,
): HistoryPageRequester {
  return async (params, registerAbort): Promise<HistoryResponse> => {
    const controller = new AbortController();
    registerAbort(() => controller.abort());

    const url = buildHistoryUrl(historyUrl, params);
    const request = () => (fetchImpl ?? invokeGlobalFetch)(url, { signal: controller.signal });
    let response = await request();
    // Retry a transient gateway failure once. Never retry a credit limit or a
    // client error. Changes of series and destroy cancel the wait and request.
    if ([502, 503, 504].includes(response.status) && !controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, 350);
        controller.signal.addEventListener("abort", done, { once: true });
      });
      controller.signal.throwIfAborted();
      response = await request();
    }

    if (!response.ok) {
      const statusText = response.statusText ? ` ${response.statusText}` : "";
      throw new Error(`History request failed: HTTP ${response.status}${statusText}`);
    }

    const json: unknown = await response.json();
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw new Error("Invalid history response: expected JSON object");
    }
    const candidate = json as { readonly bars?: unknown };
    if (!Array.isArray(candidate.bars)) {
      throw new Error("Invalid history response: missing bars array");
    }
    return json as HistoryResponse;
  };
}
