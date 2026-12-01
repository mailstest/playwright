import type { InboxHandle, MessageSummary } from './client.js';
import { MailstestApiError, MailstestScopeError } from './client.js';
import type { ReceiveEmailCriteria } from './criteria.js';
import { bodyMatches, summaryMatches } from './criteria.js';
import { notDecoded } from './extract.js';
import { isFixtureHandle } from './scope.js';
import { assertWaitTimeout } from './wait.js';

export type { ReceiveEmailCriteria };

export type ReceiveEmailOutcome =
  | { pass: true; message: MessageSummary }
  | { pass: false; observed: MessageSummary[] };

type Verdict =
  | { kind: 'match' }
  | { kind: 'reject' }
  | { kind: 'undecoded' }
  | { kind: 'gone' }
  | { kind: 'expired' };

/**
 * One candidate against every criterion. `signal`, when given, is the walk's
 * own deadline-bound AbortSignal — it bounds the detail read the same way the
 * page fetch is already bounded, so a stalled candidate read cannot hang the
 * assertion past its timeout; an abort caught here reports 'expired' rather
 * than propagating. A 404 on any read is a vanished candidate (cleared or
 * ring-evicted mid-scan). A body criterion meeting a detail answered
 * `undecoded: true` is 'undecoded': its text and HTML were never listed.
 */
async function evaluate(
  inbox: InboxHandle,
  summary: MessageSummary,
  criteria: ReceiveEmailCriteria,
  signal?: AbortSignal,
): Promise<Verdict> {
  try {
    if (!summaryMatches(summary, criteria)) return { kind: 'reject' };
    if (criteria.bodyContains === undefined) return { kind: 'match' };
    const detail = await inbox.getMessage(summary.id, { signal });
    if (detail.undecoded) return { kind: 'undecoded' };
    return bodyMatches(detail, criteria)
      ? { kind: 'match' }
      : { kind: 'reject' };
  } catch (err) {
    if (err instanceof MailstestApiError && err.status === 404) {
      return { kind: 'gone' };
    }
    const abortLike =
      (err instanceof MailstestApiError && err.status === 0) ||
      (err instanceof Error && err.name === 'AbortError');
    if (signal?.aborted && abortLike) {
      return { kind: 'expired' };
    }
    throw err;
  }
}

export async function receiveEmail(
  inbox: InboxHandle,
  criteria: ReceiveEmailCriteria,
  opts: {
    timeout: number;
    /**
     * The clock the deadline is kept on. Defaults to `performance.now()`,
     * which only moves forward: a caller's CI host may step its wall clock
     * (a container resyncing with its host, an NTP correction), and a step
     * forward across `Date.now()` arithmetic would cut the wait short of the
     * timeout the caller asked for — an assertion failing on mail that was
     * still inside its window. Injectable so the unit lane can drive it
     * (`node:test`'s timer mock fakes `Date`, never `performance`).
     */
    now?: () => number;
    /**
     * The assertion is negated (`.not`): a candidate whose body cannot be read
     * fails it at once, since its absence cannot be proven. Otherwise such a
     * candidate is skipped, and the wait fails with it by name if nothing
     * else matched.
     */
    isNot?: boolean;
  },
): Promise<ReceiveEmailOutcome> {
  assertWaitTimeout(opts.timeout, 'toReceiveEmail');
  // The fixture's inbox is shared with every other test: without `to` the
  // assertion could match, or fail on, another test's mail, so it fails at
  // once, before any request.
  if (criteria.to === undefined && isFixtureHandle(inbox)) {
    throw new MailstestScopeError(
      "mailstest: toReceiveEmail on the run fixture's inbox needs `to` (the fixture's address) — without it the assertion would see other tests' mail",
    );
  }
  // Backlog walk and wait read through the address; the detail read of a
  // candidate (`evaluate`) is by id and stays on the inbox.
  const reader =
    criteria.to === undefined ? inbox : inbox.recipient(criteria.to);
  const now = opts.now ?? (() => performance.now());
  const deadline = now() + opts.timeout;
  const observed = new Map<string, MessageSummary>();
  // The first candidate a body criterion could not read.
  let undecoded: string | undefined;
  const fail = (): ReceiveEmailOutcome => {
    if (undecoded !== undefined) throw notDecoded(undecoded);
    return { pass: false, observed: [...observed.values()] };
  };
  const skip = (candidate: MessageSummary): void => {
    if (opts.isNot) throw notDecoded(candidate.id);
    undecoded ??= candidate.id;
  };

  // Scans one or more already-known candidates in the given order; returns
  // the first match, or 'expired' when the deadline passes mid-scan
  // (including mid-candidate, via the deadline-bound signal below and a
  // recheck once evaluate() returns — a match that only resolved after the
  // deadline must not win). Only ever called with a single candidate now that
  // the full-backlog walk is scanPages' job below.
  const scan = async (
    batch: MessageSummary[],
  ): Promise<MessageSummary | 'expired' | undefined> => {
    const ac = new AbortController();
    const remaining = deadline - now();
    const timer =
      remaining > 0 ? setTimeout(() => ac.abort(), remaining) : undefined;
    if (remaining <= 0) ac.abort();
    try {
      for (const candidate of batch) {
        if (now() > deadline) return 'expired';
        const v = await evaluate(inbox, candidate, criteria, ac.signal);
        if (v.kind === 'expired') return 'expired';
        if (v.kind === 'match') {
          return now() > deadline ? 'expired' : candidate;
        }
        if (v.kind === 'reject') observed.set(candidate.id, candidate);
        else if (v.kind === 'undecoded') skip(candidate);
        else if (v.kind === 'gone') observed.delete(candidate.id); // vanished: not a message any more
      }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  // Walks the backlog page by page (newest-first, as /v1 hands it back),
  // evaluating each summary the moment its page arrives and returning on the
  // first match — a page beyond the first match, or beyond the deadline, is
  // never fetched. The page fetch itself carries a deadline-bound
  // AbortSignal, so a page still in flight when time runs out is cancelled
  // rather than awaited to completion. `watchId`, when given, is checked
  // against every summary seen so a caller can tell "walked the whole
  // backlog, no match" apart from "never reached a known id" without having
  // to hold the whole backlog itself.
  const scanPages = async (
    watchId?: string,
  ): Promise<{
    match: MessageSummary | undefined;
    expired: boolean;
    newestId: string | undefined;
    sawWatchId: boolean;
  }> => {
    const ac = new AbortController();
    const remaining = deadline - now();
    const timer =
      remaining > 0 ? setTimeout(() => ac.abort(), remaining) : undefined;
    if (remaining <= 0) ac.abort();
    let newestId: string | undefined;
    let sawWatchId = false;
    let cursor: string | undefined;
    try {
      for (;;) {
        let page: Awaited<ReturnType<typeof reader.listMessagesPage>>;
        try {
          page = await reader.listMessagesPage({ cursor, signal: ac.signal });
        } catch (err) {
          // Only a genuine abort is the deadline's own doing — a page that
          // failed for another reason (a schema mismatch, a real API error)
          // at the deadline boundary still propagates, never masquerades as
          // "expired".
          const abortLike =
            (err instanceof MailstestApiError && err.status === 0) ||
            (err instanceof Error && err.name === 'AbortError');
          if (ac.signal.aborted && abortLike) {
            return { match: undefined, expired: true, newestId, sawWatchId };
          }
          throw err;
        }
        for (const candidate of page.messages) {
          if (newestId === undefined) newestId = candidate.id;
          if (watchId !== undefined && candidate.id === watchId) {
            sawWatchId = true;
          }
          if (now() > deadline) {
            return { match: undefined, expired: true, newestId, sawWatchId };
          }
          const v = await evaluate(inbox, candidate, criteria, ac.signal);
          if (v.kind === 'expired') {
            return { match: undefined, expired: true, newestId, sawWatchId };
          }
          if (v.kind === 'match') {
            if (now() > deadline) {
              return { match: undefined, expired: true, newestId, sawWatchId };
            }
            return { match: candidate, expired: false, newestId, sawWatchId };
          }
          if (v.kind === 'reject') observed.set(candidate.id, candidate);
          else if (v.kind === 'undecoded') skip(candidate);
          else if (v.kind === 'gone') observed.delete(candidate.id); // vanished: not a message any more
        }
        if (page.nextCursor === null) {
          return { match: undefined, expired: false, newestId, sawWatchId };
        }
        cursor = page.nextCursor;
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const initial = await scanPages();
  if (initial.expired) return fail();
  if (initial.match) return { pass: true, message: initial.match };

  // Non-empty inbox: cursor on the tip, or a re-scan of the already-rejected
  // tip would falsely re-arrive. Empty inbox: no cursor, so the first real
  // arrival wins the wait.
  let since = initial.newestId;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return fail();
    const startedEmpty = since === undefined;
    const r = await reader.waitForEmail({ timeout: remaining, since });
    if (r.timedOut || r.message === null) return fail();

    if (startedEmpty) {
      // A cursor-less wait on an empty inbox has no pin to resolve from —
      // any number of messages may have landed before it resolved, and the
      // single message handed back is not guaranteed to win the walk (or
      // even be the match). Reconcile the whole backlog instead of trusting
      // it.
      const returned = r.message;
      const reconciled = await scanPages(returned.id);
      if (reconciled.expired) return fail();
      if (reconciled.match) return { pass: true, message: reconciled.match };
      // The returned message itself can be gone from the backlog already
      // (concurrent clear, or a burst ring-evicting it) — a match the wait
      // actually delivered must not be lost to the re-walk.
      if (!reconciled.sawWatchId) {
        const only = await scan([returned]);
        if (only === 'expired') return fail();
        if (only) return { pass: true, message: only };
      }
      since = reconciled.newestId ?? returned.id;
      continue;
    }

    const next = await scan([r.message]);
    if (next === 'expired') return fail();
    if (next) return { pass: true, message: next };
    since = r.message.id;
  }
}
