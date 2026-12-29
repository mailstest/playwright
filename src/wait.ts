// client.ts imports chainWait back; the cycle is safe, as each side uses the other only at call time.
import {
  isPacedRefusal,
  MailstestApiError,
  type WaitResult,
} from './client.js';

const REQUEST_CEILING_SECONDS = 55; // the /v1 endpoint's per-request cap — a transport detail the caller never sees

/**
 * The shortest follow-up leg worth issuing after a leg that answered "nothing
 * yet". A server leg's window opens when the request ARRIVES, so it answers a
 * round trip before the caller's own deadline, leaving a leftover of a few
 * milliseconds. A leg that short cannot clear the server's entry gate (its
 * reads are bounded by the leg itself) and answers 503 instead of a result —
 * so a leftover below this is spent as the deadline, and the leg that just
 * answered is the chain's answer. The first leg is always issued, whatever
 * the budget: with none left (a timeout of 0) it asks for this one second, as
 * the API refuses 0. One second is the server's own Retry-After granularity.
 */
const MIN_FOLLOW_UP_LEG_MS = 1_000;
const MAX_PAUSE_MS = 8_000;
/** A paced 429's own pause: the workspace limiter's window is at most 60 s, so its `Retry-After` is honoured whole. */
const MAX_PACED_PAUSE_MS = 60_000;

/** The longest timeout a caller may ask a wait for: past it the inbox's wait budget (30 minutes an hour) would be spent by one call. */
export const MAX_WAIT_TIMEOUT_MS = 900_000;

/**
 * Refuses a timeout that is not a finite number, or is over the cap, before any
 * request; `who` names the caller's verb. A NaN (a `Number()` of an unset
 * variable) compares false with every deadline, so its wait would never end.
 */
export function assertWaitTimeout(timeoutMs: number, who: string): void {
  if (!Number.isFinite(timeoutMs)) {
    throw new RangeError(
      `${who}: a timeout must be a finite number of milliseconds, got ${timeoutMs}`,
    );
  }
  if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
    throw new RangeError(
      `${who}: a timeout of ${timeoutMs} ms is over the 15-minute cap (${MAX_WAIT_TIMEOUT_MS} ms)`,
    );
  }
}

/**
 * A leg cut on its way: a gateway's 502/503/504, or status 0, every transport
 * failure `request()` produces (a fetch reject, a failed body read, the leg's
 * own abort). A wait only reads, so the same leg sent again answers what the
 * lost one would have, or a newer state of the same inbox. Every other
 * refusal (400, 401, 404, 409, 429 `wait-budget-exhausted`, 500, a 2xx whose
 * body is not JSON, a non-API error) is decisive.
 *
 * A 429 that only asks for time (`rate-limited`, `too-many-waits`: see
 * `isPacedRefusal`) is paced instead: the same leg again after its
 * `Retry-After`, a second by default, at most MAX_PACED_PAUSE_MS, within the room
 * the deadline leaves.
 */
function isCut(err: unknown): err is MailstestApiError {
  return (
    err instanceof MailstestApiError && [0, 502, 503, 504].includes(err.status)
  );
}

export async function chainWait(
  request: (opts: {
    timeoutSeconds: number;
    since?: string;
  }) => Promise<WaitResult>,
  opts: {
    timeoutMs: number;
    since?: string;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<WaitResult> {
  assertWaitTimeout(opts.timeoutMs, 'waitForEmail');
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + opts.timeoutMs;
  let pauseMs = MIN_FOLLOW_UP_LEG_MS;
  let cut: MailstestApiError | undefined;
  // The last leg that answered its timeout, as parsed: the chain's expiry is
  // that answer, its `evicted` the API's own word, never a count of ours.
  let expiry: WaitResult | undefined;
  for (;;) {
    const remainingMs = deadline - now();
    if (remainingMs < MIN_FOLLOW_UP_LEG_MS) {
      // A pause that overran the deadline raises its cut: an outage is never an expiry.
      if (cut !== undefined) throw cut;
      if (expiry !== undefined) return expiry;
    }
    // Neither set: the first leg, sent even when no time is left.
    const timeoutSeconds = Math.min(
      REQUEST_CEILING_SECONDS,
      (remainingMs > 0 ? remainingMs : MIN_FOLLOW_UP_LEG_MS) / 1000,
    );
    let result: WaitResult;
    try {
      result = await request({ timeoutSeconds, since: opts.since });
    } catch (err) {
      const paced = isPacedRefusal(err);
      const pause = paced
        ? Math.min(err.retryAfterMs ?? MIN_FOLLOW_UP_LEG_MS, MAX_PACED_PAUSE_MS)
        : pauseMs;
      if (
        !(paced || isCut(err)) ||
        deadline - now() < pause + MIN_FOLLOW_UP_LEG_MS
      ) {
        throw err;
      }
      cut = err;
      await sleep(pause);
      if (!paced) pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS);
      continue;
    }
    if (!result.timedOut) return result;
    expiry = result;
    cut = undefined;
    pauseMs = MIN_FOLLOW_UP_LEG_MS;
  }
}
