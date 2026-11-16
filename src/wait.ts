// client.ts imports chainWait back; the cycle is safe, as each side uses the other only at call time.
import { MailstestApiError, type WaitResult } from './client.js';

const REQUEST_CEILING_SECONDS = 55; // the /v1 endpoint's per-request cap — a transport detail the caller never sees

/**
 * The shortest follow-up leg worth issuing after a leg that answered "nothing
 * yet". A server leg's window opens when the request ARRIVES, so it answers a
 * round trip before the caller's own deadline, leaving a leftover of a few
 * milliseconds. A leg that short cannot clear the server's entry gate (its
 * reads are bounded by the leg itself) and answers 503 instead of a result —
 * so a leftover below this is spent as the deadline, and the leg that just
 * answered is the chain's answer. The first leg is always issued, whatever
 * the budget. One second is the server's own Retry-After granularity.
 */
const MIN_FOLLOW_UP_LEG_MS = 1_000;
const MAX_PAUSE_MS = 8_000;

/**
 * A leg cut on its way: a gateway's 502/503/504, or status 0, every transport
 * failure `request()` produces (a fetch reject, a failed body read, the leg's
 * own abort). A wait only reads, so the same leg sent again answers what the
 * lost one would have, or a newer state of the same inbox. Every other
 * refusal (400, 401, 404, 409, 429, 500, a 2xx whose body is not JSON, a
 * non-API error) is decisive.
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
  const now = opts.now ?? Date.now;
  const sleep =
    opts.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + opts.timeoutMs;
  let followUp = false;
  let pauseMs = MIN_FOLLOW_UP_LEG_MS;
  let cut: MailstestApiError | undefined;
  for (;;) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0 || (followUp && remainingMs < MIN_FOLLOW_UP_LEG_MS)) {
      // A pause that overran the deadline raises its cut: an outage is never an expiry.
      if (cut !== undefined) throw cut;
      return { timedOut: true, message: null };
    }
    followUp = true;
    const timeoutSeconds = Math.min(
      REQUEST_CEILING_SECONDS,
      remainingMs / 1000,
    );
    let result: WaitResult;
    try {
      result = await request({ timeoutSeconds, since: opts.since });
    } catch (err) {
      if (!isCut(err) || deadline - now() < pauseMs + MIN_FOLLOW_UP_LEG_MS) {
        throw err;
      }
      cut = err;
      await sleep(pauseMs);
      pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS);
      continue;
    }
    if (!result.timedOut) return result;
    cut = undefined;
    pauseMs = MIN_FOLLOW_UP_LEG_MS;
  }
}
