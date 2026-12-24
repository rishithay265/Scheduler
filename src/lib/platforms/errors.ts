// How a failed publish is classified. The worker's whole retry policy hangs
// off `kind`, so a publisher must pick it carefully.

export type ErrorKind =
  /** The platform said no and will keep saying no: bad media, text too long, duplicate. Never retried. */
  | "validation"
  /** The token is dead or lacks a scope. Never retried. The account is marked for reconnecting. */
  | "auth"
  /** The call definitely did not publish and may work later: 5xx on a safe call, network down. Retried with backoff. */
  | "transient"
  /** A platform limit. Definitely not published. The post waits until `retryAt` and no retry is used up. */
  | "rate_limit"
  /** The publish call was sent and no clear answer came back. Not retried until the platform has been checked. */
  | "unknown_outcome";

export class PublishError extends Error {
  readonly kind: ErrorKind;
  readonly code: string | null;
  readonly retryAt: Date | null;

  constructor(kind: ErrorKind, message: string, opts: { code?: string | number | null; retryAt?: Date | null; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "PublishError";
    this.kind = kind;
    this.code = opts.code == null ? null : String(opts.code);
    this.retryAt = opts.retryAt ?? null;
  }
}

/** Thrown when a worker finds it no longer holds the claim on a target. It must stop without publishing. */
export class LeaseLostError extends Error {
  constructor(targetId: string) {
    super(`Lost the claim on target ${targetId}`);
    this.name = "LeaseLostError";
  }
}

export type HttpResult = {
  status: number;
  headers: Headers;
  /** Parsed JSON body, or null when the body was empty or not JSON. */
  json: unknown;
  text: string;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A network-level failure: DNS, refused, reset, or our own timeout. The request may or may not have arrived. */
export class NetworkError extends Error {
  readonly timedOut: boolean;
  constructor(message: string, timedOut: boolean, cause?: unknown) {
    super(message, { cause });
    this.name = "NetworkError";
    this.timedOut = timedOut;
  }
}

/** fetch with a timeout that returns the parsed body and never throws on an HTTP status. */
export async function httpRequest(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<HttpResult> {
  const { timeoutMs = 30_000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...rest, signal: controller.signal });
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, headers: res.headers, json, text };
  } catch (e) {
    const timedOut = controller.signal.aborted;
    // Never put the URL in the message: Instagram carries the token in the query string.
    throw new NetworkError(timedOut ? `No response within ${Math.round(timeoutMs / 1000)}s` : `Network error: ${errorText(e)}`, timedOut, e);
  } finally {
    clearTimeout(timer);
  }
}

export function errorText(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const code = cause && typeof cause === "object" && "code" in cause ? ` (${String((cause as { code: unknown }).code)})` : "";
    return `${e.message}${code}`;
  }
  return String(e);
}
