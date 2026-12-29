import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReceiveEmailCriteria } from './index.js';
import { createClient, expect, MailstestApiError } from './index.js';

const KEY = 'mtst_api_secret';
const m1 = {
  id: 'm_1',
  senderName: null,
  senderAddress: 'a@b.c',
  subject: 'hi',
  sizeBytes: 1,
  parseFailed: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-08T00:00:00.000Z',
  pinned: false,
  deliveredTo: ['t@example.com'],
};
type Route = 'list' | 'detail' | 'wait';

/** An inbox on a real client whose transport answers each route through `answer`. */
function inboxAnswering(
  answer: (route: Route, init: RequestInit) => Promise<Response>,
) {
  return createClient({
    baseUrl: 'http://sut.test/',
    apiKey: KEY,
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const route: Route = path.endsWith('/wait')
        ? 'wait'
        : path.endsWith('/messages')
          ? 'list'
          : 'detail';
      return answer(route, init ?? {});
    }) as typeof fetch,
  }).inbox('in_1');
}

/** A request that never answers, rejecting as fetch does when its signal aborts. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init.signal as AbortSignal;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
const listOfM1 = () =>
  Promise.resolve(Response.json({ messages: [m1], nextCursor: null }));
const timedOut = () =>
  Promise.resolve(Response.json({ timedOut: true, message: null }));
// The refusal echoes the key, so a test sees it scrubbed out of every error.
const refused = (status: number, error: string, retryAfter?: string) =>
  Promise.resolve(
    Response.json(
      { error, echo: KEY },
      {
        status,
        headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
      },
    ),
  );

/** Neither the error nor any error in its cause chain carries the key. */
function keyless(err: unknown): true {
  for (let e = err; e instanceof Error; e = e.cause) {
    const api = e as Partial<MailstestApiError>;
    for (const text of [e.message, api.body, api.url])
      assert.ok(!String(text).includes(KEY), `the key in ${String(text)}`);
  }
  return true;
}

/** `toReceiveEmail` and `not.toReceiveEmail` both reject, each error passing `check`. */
async function bothForms(
  inbox: ReturnType<typeof inboxAnswering>,
  criteria: ReceiveEmailCriteria,
  timeout: number,
  check: (err: unknown) => true,
) {
  for (const form of [expect(inbox), expect(inbox).not])
    await assert.rejects(form.toReceiveEmail(criteria, { timeout }), check);
}

const didNotFinish =
  (why: string, timeout: number, cause?: { status: number }) =>
  (err: unknown): true => {
    assert.equal(
      (err as Error).message,
      `mailstest: toReceiveEmail did not finish its check within the ${timeout} ms timeout: ${why}`,
    );
    if (cause) {
      const c = (err as Error).cause as MailstestApiError;
      assert.equal(c.status, 0, 'the cut read: the caller’s own end');
      assert.equal(
        (c.cause as MailstestApiError).status,
        cause.status,
        'the refusal it ended',
      );
    }
    return keyless(err);
  };
const apiError = (status: number) => (err: unknown) => {
  assert.ok(err instanceof MailstestApiError, String(err));
  assert.equal(err.status, status);
  return keyless(err);
};

test('the outcome table, absent: a check that finished with no match passes not.toReceiveEmail', async () => {
  const inbox = inboxAnswering((route) =>
    route === 'wait'
      ? timedOut()
      : Promise.resolve(Response.json({ messages: [], nextCursor: null })),
  );
  await assert.doesNotReject(
    expect(inbox).not.toReceiveEmail({ subject: 'hi' }, { timeout: 50 }),
    'a finished check with no match passes the negated form',
  );
});

test('a timeout that is no finite number throws RangeError before any request: waitForEmail on an inbox and on an address, toReceiveEmail under both forms', async () => {
  for (const timeout of [Number.NaN, Number.POSITIVE_INFINITY]) {
    let requests = 0;
    const inbox = inboxAnswering((route) => {
      // A wait that asks again and again ends here, not in a hung test.
      if (++requests > 3) return refused(404, 'not-found');
      return route === 'wait'
        ? timedOut()
        : Promise.resolve(Response.json({ messages: [], nextCursor: null }));
    });
    const saysSo =
      (who: string) =>
      (err: unknown): true => {
        assert.ok(err instanceof RangeError, String(err));
        assert.equal(
          err.message,
          `${who}: a timeout must be a finite number of milliseconds, got ${timeout}`,
        );
        return true;
      };
    for (const handle of [inbox, inbox.recipient('t@example.com')])
      await assert.rejects(
        async () => handle.waitForEmail({ timeout }),
        saysSo('waitForEmail'),
      );
    await bothForms(
      inbox,
      { subject: 'hi' },
      timeout,
      saysSo('toReceiveEmail'),
    );
    assert.equal(requests, 0);
  }
});

test('the outcome table, 503: a list read or a body read answered 503 raises it under both forms', async () => {
  // The wait answers its timeout: a 503 the matcher swallowed would end as a no-match.
  await bothForms(
    inboxAnswering((route) =>
      route === 'wait' ? timedOut() : refused(503, 'unavailable'),
    ),
    { subject: 'hi' },
    1_000,
    apiError(503),
  );
  await bothForms(
    inboxAnswering((route) =>
      route === 'list'
        ? listOfM1()
        : route === 'wait'
          ? timedOut()
          : refused(503, 'unavailable'),
    ),
    { subject: 'hi', bodyContains: 'confirm' },
    1_000,
    apiError(503),
  );
});

test('the outcome table, list hang: a list read with no answer at the deadline throws did not finish under both forms', async () => {
  await bothForms(
    inboxAnswering((_route, init) => hang(init)),
    { subject: 'hi' },
    100,
    didNotFinish('a list read got no answer', 100),
  );
});

test('the outcome table, body hang: a body read with no answer at the deadline throws did not finish, naming the message, under both forms', async () => {
  await bothForms(
    inboxAnswering((route, init) =>
      route === 'list' ? listOfM1() : hang(init),
    ),
    { subject: 'hi', bodyContains: 'confirm' },
    100,
    didNotFinish('the body read of message m_1 got no answer', 100),
  );
});

test('the outcome table, 429 with no room: a paced 429 on a list or body read whose pause the deadline ends throws did not finish naming the 429 by its code, under both forms', async () => {
  await bothForms(
    inboxAnswering(() => refused(429, 'rate-limited', '60')),
    { subject: 'hi' },
    100,
    didNotFinish(
      'a list read was refused 429 rate-limited and the timeout left no room for its Retry-After',
      100,
      { status: 429 },
    ),
  );
  await bothForms(
    inboxAnswering((route) =>
      route === 'list' ? listOfM1() : refused(429, 'too-many-waits', '60'),
    ),
    { subject: 'hi', bodyContains: 'confirm' },
    100,
    didNotFinish(
      'the body read of message m_1 was refused 429 too-many-waits and the timeout left no room for its Retry-After',
      100,
      { status: 429 },
    ),
  );
});

test('a check that did not finish prints the dashboard link of the address it named, the key scrubbed, under both forms', async () => {
  const cut = 'a list read got no answer';
  const link = (to: string) =>
    `; the mail in the dashboard: http://sut.test/inboxes/in_1?to=${encodeURIComponent(to)}`;
  const hanging = inboxAnswering((_route, init) => hang(init));
  await bothForms(
    hanging,
    { to: 'T-1+a@example.com', subject: 'hi' },
    100,
    didNotFinish(`${cut}${link('T-1+a@example.com')}`, 100),
  );
  // An address holding the key: the link carries it no further.
  await bothForms(
    hanging,
    { to: `${KEY}@example.com`, subject: 'hi' },
    100,
    didNotFinish(
      `${cut}${link('KEY@example.com').replace('KEY', '[redacted]')}`,
      100,
    ),
  );
});

test('a read refused 429 twice, or a wait cut or refused 429 with no room left, raises the typed error under both forms', async () => {
  await bothForms(
    inboxAnswering(() => refused(429, 'rate-limited', '0')),
    { subject: 'hi' },
    1_000,
    apiError(429),
  );
  const emptyThen = (wait: () => Promise<Response>) =>
    inboxAnswering((route) =>
      route === 'wait'
        ? wait()
        : Promise.resolve(Response.json({ messages: [], nextCursor: null })),
    );
  await bothForms(
    emptyThen(() => refused(503, 'unavailable')),
    { subject: 'hi' },
    500,
    apiError(503),
  );
  await bothForms(
    emptyThen(() => refused(429, 'rate-limited', '60')),
    { subject: 'hi' },
    500,
    apiError(429),
  );
});

test('a toReceiveEmail failure names to, lists only mail delivered to it and prints the dashboard link', async () => {
  const to = 'T-1+a@example.com';
  const client = createClient({
    baseUrl: 'http://sut.test/',
    apiKey: 'mtst_api_secret',
    fetchImpl: (async (url: string | URL) => {
      const u = new URL(String(url));
      assert.equal(u.searchParams.get('to'), to);
      return u.pathname.endsWith('/wait')
        ? Response.json({ timedOut: true, message: null })
        : Response.json({ messages: [], nextCursor: null });
    }) as typeof fetch,
  });
  const inbox = client.inbox('in_1');
  await assert.rejects(
    expect(inbox).toReceiveEmail({ to, subject: 'hi' }, { timeout: 50 }),
    (err: unknown) => {
      const text = (err as Error).message;
      assert.match(text, /to T-1\+a@example\.com/);
      assert.ok(
        text.includes(
          `http://sut.test/inboxes/in_1?to=${encodeURIComponent(to)}`,
        ),
      );
      assert.ok(!text.includes('mtst_api_secret'));
      return true;
    },
  );
});

/** The failure text of a finished check whose wait answered `wait`, the address's backlog being `backlog`. */
async function failureWith(
  wait: Record<string, unknown>,
  backlog: (typeof m1)[],
  to: string | undefined,
): Promise<string> {
  const inbox = inboxAnswering((route) =>
    Promise.resolve(
      route === 'wait'
        ? Response.json(wait)
        : Response.json({ messages: backlog, nextCursor: null }),
    ),
  );
  const criteria: ReceiveEmailCriteria =
    to === undefined ? { subject: 'nope' } : { to, subject: 'nope' };
  let text = '';
  await assert.rejects(
    expect(inbox).toReceiveEmail(criteria, { timeout: 50 }),
    (err: unknown) => {
      text = (err as Error).message;
      assert.ok(!text.includes(KEY), 'the key stays out');
      return true;
    },
  );
  return text;
}

test('a toReceiveEmail failure says how its wait ended, in the API’s own count: evicted N after the cursor, 1000 or more, 0, not known, or no `to`', async () => {
  const to = 't@example.com';
  const timeout = { timedOut: true, message: null };
  const outcome = (text: string) =>
    /within the timeout; (.*); observed instead/.exec(text)?.[1];

  assert.equal(
    outcome(await failureWith({ ...timeout, evicted: 2 }, [m1], to)),
    "the wait timed out with evicted: 2 — the inbox's limits evicted 2 messages delivered to t@example.com after message m_1 in the last 24 hours",
    'evicted N names the count, the address and the cursor it counted after',
  );
  assert.equal(
    outcome(await failureWith({ ...timeout, evicted: 1 }, [], to)),
    "the wait timed out with evicted: 1 — the inbox's limits evicted 1 message delivered to t@example.com in the last 24 hours",
    'a wait with no cursor names none',
  );
  assert.equal(
    outcome(await failureWith({ ...timeout, evicted: 1000 }, [m1], to)),
    "the wait timed out with evicted: 1000 — the inbox's limits evicted 1000 or more messages delivered to t@example.com after message m_1 in the last 24 hours",
    'the cap reads as 1000 or more',
  );
  assert.equal(
    outcome(await failureWith({ ...timeout, evicted: 0 }, [m1], to)),
    'the wait timed out with evicted: 0 — no eviction of mail delivered to t@example.com after message m_1 is recorded in the last 24 hours',
    'evicted 0: none recorded',
  );
  assert.equal(
    outcome(await failureWith(timeout, [m1], to)),
    'the wait timed out; the count of evicted messages to t@example.com is not known',
    'no count in the answer: not known, never 0',
  );
  assert.equal(
    outcome(await failureWith(timeout, [m1], undefined)),
    'the wait timed out; a wait without `to` does not count evictions — name `to` to learn them',
    'no `to`: nothing counted',
  );
});

test('a body criterion meeting a candidate that was not decoded throws for it: toReceiveEmail when the wait ends with no match, not.toReceiveEmail at once, never passing', async () => {
  const summary = {
    id: 'm_1',
    senderName: null,
    senderAddress: 'a@b.c',
    subject: 'hi',
    sizeBytes: 1,
    parseFailed: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-08T00:00:00.000Z',
    pinned: false,
    deliveredTo: ['t@example.com'],
  };
  const client = createClient({
    baseUrl: 'http://sut.test/',
    apiKey: 'mtst_api_secret',
    fetchImpl: (async (url: string | URL) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith('/wait'))
        return Response.json({ timedOut: true, message: null });
      if (pathname.endsWith('/messages'))
        return Response.json({ messages: [summary], nextCursor: null });
      return Response.json({
        ...summary,
        recipients: { to: ['t@example.com'], cc: [] },
        date: null,
        messageId: null,
        undecoded: true,
        text: null,
        html: null,
        headers: [],
        attachments: [],
      });
    }) as typeof fetch,
  });
  const inbox = client.inbox('in_1');
  const notDecoded = {
    message: 'email not decoded, use raw (message m_1)',
  };
  await assert.rejects(
    expect(inbox).toReceiveEmail(
      { subject: 'hi', bodyContains: 'confirm' },
      { timeout: 1_000 },
    ),
    notDecoded,
  );
  await assert.rejects(
    expect(inbox).not.toReceiveEmail(
      { subject: 'hi', bodyContains: 'confirm' },
      { timeout: 1_000 },
    ),
    notDecoded,
  );
});
