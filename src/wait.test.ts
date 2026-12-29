import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MailstestApiError,
  MailstestScopeError,
  type WaitResult,
} from './client.js';
import { chainWait, MAX_WAIT_TIMEOUT_MS } from './wait.js';

const summary = {
  id: 'm1',
  senderName: null,
  senderAddress: 'a@b.c',
  subject: 's',
  sizeBytes: 1,
  parseFailed: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-08T00:00:00.000Z',
  pinned: false,
  deliveredTo: [],
};

test('a single request suffices under the 55s ceiling', async () => {
  const calls: number[] = [];
  const result = await chainWait(
    async ({ timeoutSeconds }) => {
      calls.push(timeoutSeconds);
      return { timedOut: false, message: summary };
    },
    // A clock that stands still: on the real one, a millisecond passing
    // before the request would ask for 29.999 s.
    { timeoutMs: 30_000, now: () => 0 },
  );
  assert.deepEqual(calls, [30]);
  assert.equal(result.timedOut, false);
});

test('a caller timeout past the ceiling chains requests, cursor carried, and expires structured', async () => {
  let clock = 0;
  const calls: { timeoutSeconds: number; since?: string }[] = [];
  const result = await chainWait(
    async (opts) => {
      calls.push(opts);
      clock += opts.timeoutSeconds * 1000; // each request runs its full window
      return { timedOut: true, message: null };
    },
    { timeoutMs: 120_000, since: 'm0', now: () => clock },
  );
  assert.deepEqual(
    calls.map((c) => c.timeoutSeconds),
    [55, 55, 10],
  );
  assert.ok(
    calls.every((c) => c.since === 'm0'),
    'a quiet chain never moves the cursor',
  );
  assert.deepEqual(result, { timedOut: true, message: null });
});

test('a sub-second budget is sent as an exact fraction (no 1s floor), and a timeout stops the chain without a second request', async () => {
  let clock = 0;
  const calls: number[] = [];
  const result = await chainWait(
    async ({ timeoutSeconds }) => {
      calls.push(timeoutSeconds);
      clock += 100; // the request runs its full window
      return { timedOut: true, message: null };
    },
    { timeoutMs: 100, now: () => clock },
  );
  assert.deepEqual(calls, [0.1]);
  assert.deepEqual(result, { timedOut: true, message: null });
});

test('a request failure propagates — never swallowed into a timeout', async () => {
  await assert.rejects(
    chainWait(
      async () => {
        throw new Error('401 from the API');
      },
      { timeoutMs: 90_000 },
    ),
    /401/,
  );
});

test('a leg that answers timed out a few milliseconds short of the deadline ends the chain — no leftover request the server cannot serve', async () => {
  let clock = 0;
  const calls: number[] = [];
  const result = await chainWait(
    async ({ timeoutSeconds }) => {
      calls.push(timeoutSeconds);
      // The server's window closes before the client's: its own clock starts
      // when the request arrives, so the answer lands a round trip early.
      clock += Math.max(timeoutSeconds * 1000 - 3, 1);
      return { timedOut: true, message: null };
    },
    { timeoutMs: 3_000, now: () => clock },
  );
  assert.deepEqual(calls, [3]);
  assert.deepEqual(result, { timedOut: true, message: null });
});

test('a leftover of at least one follow-up leg is still waited on', async () => {
  let clock = 0;
  const calls: number[] = [];
  await chainWait(
    async ({ timeoutSeconds }) => {
      calls.push(timeoutSeconds);
      clock += Math.min(timeoutSeconds * 1000, 55_000);
      return { timedOut: true, message: null };
    },
    { timeoutMs: 56_000, now: () => clock },
  );
  assert.deepEqual(calls, [55, 1]);
});

const apiError = (status: number) =>
  new MailstestApiError(status, 'refused', 'http://x/v1/inboxes/in_1/wait');

const delivered: WaitResult = { timedOut: false, message: summary };
const quiet: WaitResult = { timedOut: true, message: null };

// A virtual clock: a leg answers at once, a quiet one after its full window,
// and the injected sleep advances the clock by the pause it is asked for.
function script(legs: (WaitResult | Error)[]) {
  const h = {
    clock: 0,
    sleeps: [] as number[],
    calls: [] as { timeoutSeconds: number; since?: string }[],
  };
  const request = async (o: { timeoutSeconds: number; since?: string }) => {
    h.calls.push(o);
    const leg = legs[h.calls.length - 1];
    if (leg === undefined) throw new Error('no leg scripted');
    if (leg instanceof Error) throw leg;
    if (leg.timedOut) h.clock += o.timeoutSeconds * 1000;
    return leg;
  };
  const sleep = async (ms: number) => {
    h.sleeps.push(ms);
    h.clock += ms;
  };
  return { h, request, opts: { now: () => h.clock, sleep } };
}

for (const status of [502, 503, 504, 0]) {
  test(`a leg cut with ${status} is re-issued once after one second with the same cursor, and the next leg's message is the answer`, async () => {
    const { h, request, opts } = script([apiError(status), delivered]);
    const result = await chainWait(request, {
      ...opts,
      timeoutMs: 30_000,
      since: 'm0',
    });
    assert.deepEqual(result, delivered);
    assert.deepEqual(h.sleeps, [1_000]);
    assert.deepEqual(h.calls, [
      { timeoutSeconds: 30, since: 'm0' },
      { timeoutSeconds: 29, since: 'm0' },
    ]);
  });
}

for (const [name, err] of [
  ['400', apiError(400)],
  ['401', apiError(401)],
  ['404', apiError(404)],
  ['409', apiError(409)],
  ['429', apiError(429)],
  ['500', apiError(500)],
  ['a non-API error', new Error('zod parse')],
  ['a MailstestScopeError', new MailstestScopeError('not delivered to x')],
] as const) {
  test(`${name} is raised after exactly one request, never re-issued`, async () => {
    const { h, request, opts } = script([err, delivered]);
    await assert.rejects(
      chainWait(request, { ...opts, timeoutMs: 90_000 }),
      (raised) => raised === err,
    );
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.sleeps, []);
  });
}

test('consecutive cuts pause 1, 2, 4, 8, 8 seconds', async () => {
  const { h, request, opts } = script([
    ...[502, 503, 504, 0, 503].map(apiError),
    delivered,
  ]);
  assert.deepEqual(
    await chainWait(request, { ...opts, timeoutMs: 120_000 }),
    delivered,
  );
  assert.deepEqual(h.sleeps, [1_000, 2_000, 4_000, 8_000, 8_000]);
});

test('a quiet leg between two cuts resets the pause to one second', async () => {
  const { h, request, opts } = script([
    apiError(503),
    apiError(503),
    quiet,
    apiError(503),
    delivered,
  ]);
  assert.deepEqual(
    await chainWait(request, { ...opts, timeoutMs: 120_000 }),
    delivered,
  );
  assert.deepEqual(h.sleeps, [1_000, 2_000, 1_000]);
});

test('a cut followed by a quiet leg that runs to the deadline expires structured, never raising the stale cut', async () => {
  const { h, request, opts } = script([apiError(503), quiet]);
  assert.deepEqual(
    await chainWait(request, { ...opts, timeoutMs: 30_000 }),
    quiet,
  );
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.sleeps, [1_000]);
});

test('a cut that leaves less than the pause plus a one-second leg is raised unchanged, with no further request and no sleep past the deadline', async () => {
  const last = apiError(504);
  const { h, request, opts } = script([apiError(502), last, delivered]);
  await assert.rejects(
    chainWait(request, { ...opts, timeoutMs: 2_500 }),
    (raised) => raised === last,
  );
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.sleeps, [1_000]);
  assert.ok(h.clock <= 2_500);
});

test('a 100 ms budget whose first leg is cut raises that cut at once', async () => {
  const first = apiError(503);
  const { h, request, opts } = script([first, delivered]);
  await assert.rejects(
    chainWait(request, { ...opts, timeoutMs: 100 }),
    (raised) => raised === first,
  );
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
});

test('a pause that overruns the deadline raises the cut, never a timeout', async () => {
  const first = apiError(503);
  const { h, request, opts } = script([first, delivered]);
  await assert.rejects(
    chainWait(request, {
      ...opts,
      sleep: async (ms) => {
        h.clock += ms + 600; // a late timer
      },
      timeoutMs: 2_000,
    }),
    (raised) => raised === first,
  );
  assert.equal(h.calls.length, 1);
});

test('a timeout of 900001 ms throws RangeError before any request', async () => {
  let calls = 0;
  await assert.rejects(
    chainWait(
      async () => {
        calls += 1;
        return { timedOut: true, message: null };
      },
      { timeoutMs: MAX_WAIT_TIMEOUT_MS + 1 },
    ),
    (e: unknown) =>
      e instanceof RangeError &&
      e.message ===
        'waitForEmail: a timeout of 900001 ms is over the 15-minute cap (900000 ms)',
  );
  assert.equal(calls, 0);
});

test('a timeout that is no finite number throws RangeError before any request', async () => {
  for (const timeoutMs of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    let calls = 0;
    await assert.rejects(
      chainWait(
        async () => {
          // A wait that asks again and again ends here, not in a hung test.
          if (++calls > 3) throw new Error('the wait never ends');
          return { timedOut: true, message: null };
        },
        { timeoutMs },
      ),
      (e: unknown) =>
        e instanceof RangeError &&
        e.message ===
          `waitForEmail: a timeout must be a finite number of milliseconds, got ${timeoutMs}`,
    );
    assert.equal(calls, 0);
  }
});

test('a timeout of exactly 900000 ms is accepted', async () => {
  const result = await chainWait(
    async () => ({ timedOut: false, message: summary }),
    { timeoutMs: MAX_WAIT_TIMEOUT_MS },
  );
  assert.equal(result.timedOut, false);
});

test('a 429 wait-budget-exhausted is raised after one request', async () => {
  let calls = 0;
  await assert.rejects(
    chainWait(
      async () => {
        calls += 1;
        throw new MailstestApiError(
          429,
          '{"error":"wait-budget-exhausted"}',
          'http://x/v1',
        );
      },
      { timeoutMs: 30_000, sleep: async () => {} },
    ),
    (e: unknown) => e instanceof MailstestApiError && e.status === 429,
  );
  assert.equal(calls, 1);
});

const refusal = (slug: string, retryAfterMs?: number) =>
  new MailstestApiError(
    429,
    `{"error":"${slug}"}`,
    'http://x/v1/inboxes/in_1/wait',
    retryAfterMs,
  );

test('a 429 rate-limited pauses its whole Retry-After up to 60 s, then answers', async () => {
  const { h, request, opts } = script([
    refusal('rate-limited', 60_000),
    refusal('rate-limited', 90_000),
    delivered,
  ]);
  assert.deepEqual(
    await chainWait(request, { ...opts, timeoutMs: 180_000, since: 'm0' }),
    delivered,
  );
  assert.deepEqual(h.sleeps, [60_000, 60_000], 'capped at 60 s');
  assert.equal(h.calls[1]?.since, 'm0', 'the same cursor');
});

test('a 429 too-many-waits pauses its Retry-After of 1 s, and a 429 with none pauses 1 s', async () => {
  const { h, request, opts } = script([
    refusal('too-many-waits', 1_000),
    refusal('rate-limited'),
    delivered,
  ]);
  assert.deepEqual(
    await chainWait(request, { ...opts, timeoutMs: 60_000 }),
    delivered,
  );
  assert.deepEqual(h.sleeps, [1_000, 1_000], 'never doubled');
});

test('a 429 that asks for more than the room left is raised with its status', async () => {
  const { h, request, opts } = script([refusal('rate-limited', 6_000)]);
  await assert.rejects(
    chainWait(request, { ...opts, timeoutMs: 5_000 }),
    (e: unknown) => e instanceof MailstestApiError && e.status === 429,
  );
  assert.deepEqual(h.sleeps, []);
});

const counted = (evicted: number): WaitResult => ({
  timedOut: true,
  message: null,
  evicted,
});

test('a chained expiry is its last quiet leg as answered — 1 then 5 is 5, 5 then 1 is 1, never the first or the largest', async () => {
  for (const [legs, want] of [
    [[counted(1), counted(5), counted(7)], counted(7)],
    [[counted(5), counted(1), counted(0)], counted(0)],
    [[counted(7), counted(1000), counted(1)], counted(1)],
  ] as const) {
    const { request, opts } = script([...legs]);
    const result = await chainWait(request, { ...opts, timeoutMs: 120_000 });
    assert.deepEqual(result, want);
  }
});

test('a last leg with no count ends the chain with none, whatever an earlier leg counted', async () => {
  const { request, opts } = script([counted(3), counted(2), quiet]);
  const result = await chainWait(request, { ...opts, timeoutMs: 120_000 });
  assert.deepEqual(result, quiet);
  assert.ok(!('evicted' in result), 'no count answered last, none handed out');
});

test('a timeout of 0 sends exactly one request, for one second, and answers what it answered: stored mail or the timeout', async () => {
  for (const [answer, want] of [
    [delivered, delivered],
    [counted(1), counted(1)],
    [quiet, quiet],
  ] as const) {
    const { h, request, opts } = script([answer]);
    const result = await chainWait(request, {
      ...opts,
      since: 'm0',
      timeoutMs: 0,
    });
    assert.deepEqual(h.calls, [{ timeoutSeconds: 1, since: 'm0' }]);
    assert.deepEqual(result, want);
  }
});

test('a timeout of 0 whose one request is refused or cut raises it, never a timeout', async () => {
  for (const status of [0, 429, 503]) {
    const { h, request, opts } = script([apiError(status)]);
    await assert.rejects(
      chainWait(request, { ...opts, timeoutMs: 0 }),
      (e: unknown) => e instanceof MailstestApiError && e.status === status,
    );
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.sleeps, []);
  }
});

test('a clock that ticks past a 1 ms timeout before the request still sends it', async () => {
  let clock = 0;
  const calls: number[] = [];
  const result = await chainWait(
    async ({ timeoutSeconds }) => {
      calls.push(timeoutSeconds);
      return delivered;
    },
    { timeoutMs: 1, now: () => clock++ },
  );
  assert.deepEqual(calls, [1]);
  assert.deepEqual(result, delivered);
});

test('a timeout between 1 ms and 1 s is sent as given, once', async () => {
  for (const timeoutMs of [1, 300, 999]) {
    const { h, request, opts } = script([quiet]);
    const result = await chainWait(request, { ...opts, timeoutMs });
    assert.deepEqual(
      h.calls.map((c) => c.timeoutSeconds),
      [timeoutMs / 1000],
    );
    assert.deepEqual(result, quiet);
  }
});

test('a cut after a counted quiet leg is raised, never answered as that leg', async () => {
  const { request, opts } = script([counted(1), apiError(503)]);
  await assert.rejects(
    chainWait(request, { ...opts, timeoutMs: 56_500 }),
    (e: unknown) => e instanceof MailstestApiError && e.status === 503,
  );
});
