import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import {
  buildV1Url,
  createClient,
  MailstestApiError,
  MailstestScopeError,
  parseFilename,
  redactSecret,
} from './client.js';
import { markFixtureHandle } from './scope.js';

test('API errors never echo the key or Authorization header', () => {
  const err = new MailstestApiError(
    401,
    '{"error":"unauthenticated"}',
    'http://x/v1/inboxes',
  );
  const dump = `${err.name} ${err.message} ${err.stack} ${err.body}`;
  assert.ok(
    !dump.includes('mtst_api_'),
    'error output must not carry key material',
  );
  assert.equal(err.status, 401);
});

test('v1 URLs are built under the /v1 prefix with encoded segments', () => {
  assert.equal(
    buildV1Url('http://localhost:3000', ['inboxes', 'a b', 'messages']),
    'http://localhost:3000/v1/inboxes/a%20b/messages',
  );
});

test('parseFilename reads the plain filename param when there is no extended param', () => {
  assert.equal(parseFilename('attachment; filename="a.png"'), 'a.png');
});

test('parseFilename prefers the RFC 5987 extended param, decoded, over the ASCII fallback', () => {
  assert.equal(
    parseFilename(
      'attachment; filename="fallback_.png"; filename*=UTF-8\'\'%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82.png',
    ),
    'привет.png',
  );
});

test('parseFilename never decodes the plain filename param and does not throw on a bare %', () => {
  assert.equal(
    parseFilename('attachment; filename="100% done.pdf"'),
    '100% done.pdf',
  );
});

test('parseFilename returns null for a missing header', () => {
  assert.equal(parseFilename(null), null);
});

test('redactSecret scrubs every occurrence of the secret, including in a Bearer header echo', () => {
  assert.equal(
    redactSecret(
      'token invalid: Bearer mtst_api_x, saw mtst_api_x',
      'mtst_api_x',
    ),
    'token invalid: Bearer [redacted], saw [redacted]',
  );
});

test('redactSecret never splits on an empty secret', () => {
  assert.equal(redactSecret('unchanged', ''), 'unchanged');
});

test('an error response body has the configured key redacted before the error is thrown', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () =>
      new Response('bad key: Bearer mtst_api_secret', { status: 401 }),
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.ok(
      !err.body.includes('mtst_api_secret'),
      'body must not carry the key',
    );
    assert.match(err.body, /Bearer \[redacted\]/);
    return true;
  });
});

test('a MailstestApiError from a non-ok response passes through the catch untouched, keeping its original status', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => new Response('revoked', { status: 401 }),
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 401);
    return true;
  });
});

test('a transport error thrown by fetchImpl is redacted and rethrown as a status-0 MailstestApiError', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => {
      throw new Error('boom Bearer mtst_api_secret');
    },
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 0);
    assert.ok(!err.message.includes('mtst_api_secret'), 'message leaks key');
    assert.ok(!err.body.includes('mtst_api_secret'), 'body leaks key');
    return true;
  });
});

test('a body-read failure on an ok response (e.g. a stream that rejects mid-read) is caught and redacted, not left to propagate raw', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          Promise.reject(new Error('stream fail Bearer mtst_api_secret')),
      }) as unknown as Response,
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 0);
    assert.ok(!err.message.includes('mtst_api_secret'), 'message leaks key');
    assert.ok(!err.body.includes('mtst_api_secret'), 'body leaks key');
    return true;
  });
});

test('the key never leaks via the URL in a MailstestApiError when it is used as request input (e.g. a message id)', async () => {
  const key = 'mtst_api_secret';
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: key,
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  await assert.rejects(client.inbox('in_1').getMessage(key), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.ok(!err.message.includes(key), 'message leaks key via url');
    assert.ok(!String(err).includes(key), 'stringified error leaks key');
    return true;
  });
});

test('a malformed successful wait body is raised after one request with its own status, redacted — JSON.parse must not quote the key', async () => {
  const key = 'mtst_api_secret';
  let requests = 0;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: key,
    fetchImpl: async () => {
      requests++;
      return new Response(`${key}{`, { status: 200 });
    },
  });
  await assert.rejects(
    client.inbox('in_1').waitForEmail({ timeout: 5_000 }),
    (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 200, 'a whole answer, not a cut');
      assert.equal(requests, 1, 'never re-issued');
      assert.ok(
        !err.message.includes(key),
        'message leaks key via parse error',
      );
      assert.ok(!err.body.includes(key), 'body leaks key via parse error');
      return true;
    },
  );
});

test('an explicitly empty wait cursor is forwarded, not silently dropped to cursorless', async () => {
  const urls: string[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response('{"timedOut":true,"message":null}', { status: 200 });
    },
  });
  const result = await client.inbox('in_1').waitForEmail({
    since: '',
    timeout: 50,
  });
  assert.equal(result.timedOut, true);
  assert.ok(
    urls[0]?.includes('since='),
    'the empty cursor must reach the server (its garbage-cursor walk differs from cursorless)',
  );
});

test('a timeout the server counts with `evicted` reaches the tester with the count as answered; a timeout without it carries none', async () => {
  const urls: string[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response('{"timedOut":true,"message":null,"evicted":1}', {
        status: 200,
      });
    },
  });
  const result = await client
    .inbox('in_1')
    .recipient('a@example.com')
    .waitForEmail({ timeout: 50 });
  // the server was asked for this address and answered its count
  assert.ok(
    urls.some((u) => u.includes('/wait?') && u.includes('to=a%40example.com')),
    `a scoped wait was asked: ${urls.join(' ')}`,
  );
  // The public type declares the count: optional, a number.
  const count: number | undefined = result.evicted;
  assert.equal(count, 1);
  assert.deepEqual(result, { timedOut: true, message: null, evicted: 1 });

  const plain = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () =>
      new Response('{"timedOut":true,"message":null}', { status: 200 }),
  });
  const unscoped = await plain.inbox('in_1').waitForEmail({ timeout: 50 });
  assert.deepEqual(unscoped, { timedOut: true, message: null });
  assert.ok(!('evicted' in unscoped), 'no count answered, none handed out');
});

/** The error a client holding `apiKey` raises for one answer of `status` with `body`. */
async function refusalOf(
  status: number,
  body: string,
  apiKey = 'mtst_api_secret',
): Promise<MailstestApiError> {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey,
    fetchImpl: async () => new Response(body, { status }),
  });
  try {
    await client.listInboxes();
  } catch (err) {
    assert.ok(err instanceof MailstestApiError, String(err));
    return err;
  }
  assert.fail('the answer was not refused');
}

test('a refusal carries the API error code as `code` and names it in its message; no code, no word', async () => {
  for (const code of [
    'rate-limited',
    'too-many-waits',
    'wait-budget-exhausted',
    'not-found',
  ]) {
    // 409: an ordinary verb sends a paced 429 again after its pause, which
    // would only slow the test; the code is read the same for any status.
    const err = await refusalOf(409, JSON.stringify({ error: code }));
    assert.equal(err.code, code);
    assert.equal(
      err.message,
      `mailstest API request failed with 409 ${code} for http://x/v1/inboxes`,
    );
  }
  const longest = `a${'b'.repeat(63)}`;
  assert.equal(
    (await refusalOf(400, JSON.stringify({ error: longest }))).code,
    longest,
    '64 characters is a code',
  );
  for (const [why, body] of [
    ['65 characters', JSON.stringify({ error: `${longest}c` })],
    ['capitals', '{"error":"Rate-Limited"}'],
    ['empty', '{"error":""}'],
    ['a number', '{"error":429}'],
    ['not JSON', 'Internal Server Error'],
    ['an array', '["rate-limited"]'],
    ['null', 'null'],
    ['no error key', '{"message":"rate-limited"}'],
  ] as const) {
    const err = await refusalOf(500, body);
    assert.equal(err.code, undefined, why);
    assert.equal(
      err.message,
      'mailstest API request failed with 500 for http://x/v1/inboxes',
      why,
    );
  }
});

test('the key reaches neither `code` nor the message, even as the error code itself', async () => {
  const key = 'mtst_api_secret';
  for (const body of [
    JSON.stringify({ error: key }),
    JSON.stringify({ error: 'wait-budget-exhausted', echo: key }),
  ]) {
    const err = await refusalOf(429, body);
    assert.ok(!String(err.code).includes(key), `code: ${err.code}`);
    assert.ok(!err.message.includes(key), err.message);
    assert.ok(!err.body.includes(key), err.body);
  }
  // A key that is itself of a code's form: the code is read from the
  // scrubbed body, so it never becomes the key.
  const slugKey = 'leaky-key';
  const err = await refusalOf(409, JSON.stringify({ error: slugKey }), slugKey);
  assert.equal(err.code, undefined, 'the scrubbed code is no code');
  assert.ok(!err.message.includes(slugKey), err.message);
});

test('a transport failure has no error code', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => {
      throw new Error('{"error":"rate-limited"}');
    },
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 0);
    assert.equal(err.code, undefined);
    return true;
  });
});

test('the key never leaks via the URL when passed as a wait cursor', async () => {
  const key = 'mtst_api_secret';
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: key,
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  await assert.rejects(
    client.inbox('in_1').waitForEmail({ since: key, timeout: 50 }),
    (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.ok(!err.message.includes(key), 'message leaks key via url');
      assert.ok(!String(err).includes(key), 'stringified error leaks key');
      return true;
    },
  );
});

test('an inbox handle exposes redactSecrets, scrubbing the configured key', () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => new Response('unused'),
  });
  assert.equal(
    client.inbox('in_1').redactSecrets('x mtst_api_secret y'),
    'x [redacted] y',
  );
});

test('a wait request aborts in transport, as an error, when the server never responds', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const pending = client.inbox('in_1').waitForEmail({ timeout: 1_000 });
    const assertion = assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 0);
      assert.match(err.body, /request timed out in transport/);
      return true;
    });
    // 1 wait-second (floor) + 10s transport grace.
    mock.timers.tick(11_000);
    await assertion;
  } finally {
    mock.timers.reset();
  }
});

test('a wait request aborts in transport when headers resolve but the body stream stalls', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let signal: AbortSignal | undefined;
    let onTextCalled: () => void;
    // Signals once .text() is actually invoked, so the test can wait for
    // the abort listener to be registered before ticking the clock —
    // fetchImpl resolving is a separate microtask hop from the code that
    // reads the body, and ticking too early would fire the abort before
    // anything is listening for it.
    const textCalled = new Promise<void>((resolve) => {
      onTextCalled = resolve;
    });
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async (_url, init) => {
        signal = init?.signal ?? undefined;
        return {
          ok: true,
          status: 200,
          text: () =>
            new Promise((_resolve, reject) => {
              onTextCalled();
              signal?.addEventListener('abort', () => {
                reject(new DOMException('aborted', 'AbortError'));
              });
            }),
        } as unknown as Response;
      },
    });
    const pending = client.inbox('in_1').waitForEmail({ timeout: 1_000 });
    const assertion = assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 0);
      assert.match(err.body, /request timed out in transport/);
      return true;
    });
    await textCalled;
    // 1 wait-second (floor) + 10s transport grace — same abort budget as
    // the header-stall case; only the stall point moves to the body read.
    mock.timers.tick(11_000);
    await assertion;
  } finally {
    mock.timers.reset();
  }
});

// Steps the mocked clock a second at a time until `p` settles, yielding to
// every pending callback first so a pause is armed before the clock passes it.
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!done) mock.timers.tick(1_000);
  }
  return p;
}

test('a wait leg lost in transport is re-issued with the same cursor, and the next leg answers', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const urls: string[] = [];
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async (url) => {
        urls.push(String(url));
        if (urls.length === 1) throw new TypeError('fetch failed');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ timedOut: false, message: summary('m1') }),
        } as unknown as Response;
      },
    });
    const result = await settle(
      client.inbox('in_1').waitForEmail({ since: 'm0', timeout: 5_000 }),
    );
    assert.equal(result.message?.id, 'm1');
    assert.equal(urls.length, 2);
    assert.ok(urls.every((u) => new URL(u).searchParams.get('since') === 'm0'));
  } finally {
    mock.timers.reset();
  }
});

test('a wait answered 503 on every leg raises the 503 at its deadline, its key redacted', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let legs = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => {
        legs++;
        return {
          ok: false,
          status: 503,
          text: async () => 'upstream down, Bearer mtst_api_secret',
        } as unknown as Response;
      },
    });
    await assert.rejects(
      settle(client.inbox('in_1').waitForEmail({ timeout: 5_000 })),
      (err: unknown) => {
        assert.ok(err instanceof MailstestApiError);
        assert.equal(err.status, 503);
        assert.ok(
          !err.message.includes('mtst_api_secret'),
          'message leaks key',
        );
        assert.ok(!err.body.includes('mtst_api_secret'), 'body leaks key');
        return true;
      },
    );
    // Legs at 0, 1 and 3 s; at 3 s the 2 s left cannot hold a 4 s pause.
    assert.equal(legs, 3);
  } finally {
    mock.timers.reset();
  }
});

function summary(id: string) {
  return {
    id,
    senderName: null,
    senderAddress: 'a@b.c',
    subject: 's',
    sizeBytes: 1,
    parseFailed: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-08T00:00:00.000Z',
    deliveredTo: [],
    pinned: false,
  };
}

test('listMessages follows nextCursor page by page until none remains, handing back every page in order', async () => {
  const urls: string[] = [];
  const pages = [
    { messages: [summary('m3'), summary('m2')], nextCursor: 'm2' },
    { messages: [summary('m1')], nextCursor: null },
  ];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify(pages[urls.length - 1]), {
        status: 200,
      });
    },
  });
  const all = await client.inbox('in_1').listMessages();
  assert.deepEqual(
    all.map((m) => m.id),
    ['m3', 'm2', 'm1'],
  );
  assert.deepEqual(urls, [
    'http://x/v1/inboxes/in_1/messages',
    'http://x/v1/inboxes/in_1/messages?cursor=m2',
  ]);
  assert.equal(all[0]?.expiresAt, '2026-01-08T00:00:00.000Z');
  assert.equal(all[0]?.pinned, false);
});

test('listMessagesPage sends the cursor query param and hands back the raw page, cursor and all', async () => {
  const urls: string[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({ messages: [summary('m2')], nextCursor: 'm2' }),
        { status: 200 },
      );
    },
  });
  const page = await client.inbox('in_1').listMessagesPage({ cursor: 'm3' });
  assert.deepEqual(
    page.messages.map((m) => m.id),
    ['m2'],
  );
  assert.equal(page.nextCursor, 'm2');
  assert.equal(urls[0], 'http://x/v1/inboxes/in_1/messages?cursor=m3');
});

test('listMessages threads a caller signal into every page request while still concatenating pages', async () => {
  const seenSignals: (AbortSignal | undefined)[] = [];
  const pages = [
    { messages: [summary('m2')], nextCursor: 'm2' },
    { messages: [summary('m1')], nextCursor: null },
  ];
  const controller = new AbortController();
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (_url, init) => {
      seenSignals.push(init?.signal ?? undefined);
      return new Response(JSON.stringify(pages[seenSignals.length - 1]), {
        status: 200,
      });
    },
  });
  const all = await client
    .inbox('in_1')
    .listMessages({ signal: controller.signal });
  assert.deepEqual(
    all.map((m) => m.id),
    ['m2', 'm1'],
  );
  assert.deepEqual(seenSignals, [controller.signal, controller.signal]);
});

test('an already-aborted signal passed to listMessages surfaces as a MailstestApiError, not an unhandled rejection', async () => {
  const controller = new AbortController();
  controller.abort();
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async () => {
      throw new DOMException('aborted', 'AbortError');
    },
  });
  await assert.rejects(
    client.inbox('in_1').listMessages({ signal: controller.signal }),
    (err: unknown) => err instanceof MailstestApiError && err.status === 0,
  );
});

test('deleteMessage issues a DELETE on the message path and resolves to nothing once the receipt parses', async () => {
  let seen: { url: string; method: string | undefined } | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), method: init?.method };
      return new Response('{"deleted":true}', { status: 200 });
    },
  });
  assert.equal(await client.inbox('in_1').deleteMessage('m1'), undefined);
  assert.deepEqual(seen, {
    url: 'http://x/v1/inboxes/in_1/messages/m1',
    method: 'DELETE',
  });
});

test('clear names the whole inbox with all=true, as the server requires', async () => {
  let seen: { url: string; method: string | undefined } | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), method: init?.method };
      return new Response('{"cleared":true,"count":2}', { status: 200 });
    },
  });
  assert.deepEqual(await client.inbox('in_1').clear(), {
    cleared: true,
    count: 2,
  });
  assert.deepEqual(seen, {
    url: 'http://x/v1/inboxes/in_1/messages?all=true',
    method: 'DELETE',
  });
});

test('setPinned issues a JSON PATCH on the message path and returns the resulting pin state', async () => {
  let seen:
    | {
        url: string;
        method: string | undefined;
        contentType: string | null;
        body: unknown;
      }
    | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url, init) => {
      seen = {
        url: String(url),
        method: init?.method,
        contentType: new Headers(init?.headers).get('content-type'),
        body: init?.body,
      };
      return new Response('{"id":"m1","pinned":true}', { status: 200 });
    },
  });
  const result = await client.inbox('in_1').setPinned('m1', true);
  assert.deepEqual(result, { id: 'm1', pinned: true });
  assert.deepEqual(seen, {
    url: 'http://x/v1/inboxes/in_1/messages/m1',
    method: 'PATCH',
    contentType: 'application/json',
    body: '{"pinned":true}',
  });
});

test('a pin refused at the cap surfaces as a MailstestApiError carrying status 409 and the reason', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async () =>
      new Response('{"error":"pin-cap","cap":10}', { status: 409 }),
  });
  await assert.rejects(
    client.inbox('in_1').setPinned('m1', true),
    (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 409);
      assert.match(err.body, /pin-cap/);
      return true;
    },
  );
});

test('createInbox issues a JSON POST at the collection and returns the reveal whole', async () => {
  let seen:
    | {
        url: string;
        method: string | undefined;
        contentType: string | null;
        body: unknown;
      }
    | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url, init) => {
      seen = {
        url: String(url),
        method: init?.method,
        contentType: new Headers(init?.headers).get('content-type'),
        body: init?.body,
      };
      return new Response(
        '{"id":"in_1","name":"run-1","username":"u1","password":"p1","replayed":false,"expiresAt":null}',
        { status: 201 },
      );
    },
  });
  const reveal = await client.createInbox({ name: 'run-1' });
  assert.deepEqual(reveal, {
    id: 'in_1',
    name: 'run-1',
    username: 'u1',
    password: 'p1',
    // An issuance, never a replay: this create declared no idempotency key.
    replayed: false,
    // A durable create: no lifetime was declared, so the server answers this
    // null.
    expiresAt: null,
  });
  assert.deepEqual(seen, {
    url: 'http://x/v1/inboxes',
    method: 'POST',
    contentType: 'application/json',
    body: '{"name":"run-1"}',
  });
});

test('a create refused at the plan cap surfaces as a MailstestApiError carrying status 409 and the cap', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async () =>
      new Response('{"error":"inbox-cap-reached","cap":1}', { status: 409 }),
  });
  await assert.rejects(client.createInbox({ name: 'past-the-cap' }), (err) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 409);
    // The body stays a raw string — only 2xx bodies meet a schema — so the
    // caller reads the cap the SERVER named rather than one of its own.
    assert.match(err.body, /"cap":1/);
    return true;
  });
});

test('deleteInbox issues a JSON DELETE at the inbox path and resolves to nothing once the receipt parses', async () => {
  let seen:
    | { url: string; method: string | undefined; body: unknown }
    | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (url, init) => {
      seen = { url: String(url), method: init?.method, body: init?.body };
      return new Response('{"deleted":true}', { status: 200 });
    },
  });
  assert.equal(
    await client.deleteInbox('in_1', { confirmName: 'run-1' }),
    undefined,
  );
  assert.deepEqual(seen, {
    url: 'http://x/v1/inboxes/in_1',
    method: 'DELETE',
    body: '{"confirmName":"run-1"}',
  });
});

test('a delete refused for a mismatched confirmation surfaces as a 400 MailstestApiError carrying the reason, and the key never rides its message', async () => {
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async () =>
      new Response('{"error":"confirm-name-mismatch"}', { status: 400 }),
  });
  await assert.rejects(
    client.deleteInbox('in_1', { confirmName: 'wrong' }),
    (err) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 400);
      assert.match(err.body, /confirm-name-mismatch/);
      assert.ok(!err.message.includes('mtst_api_k'));
      return true;
    },
  );
});

test("a client scrubs the secrets it issued itself — a create's password and a mint's key", async () => {
  const PASSWORD = 'issued-smtp-password';
  const MINTED = 'mtst_run_issued_key';
  let phase: 'issue' | 'fail' = 'issue';
  const client = createClient({
    baseUrl: 'http://sut.test',
    apiKey: 'mtst_api_own',
    fetchImpl: (async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      if (phase === 'issue' && path === '/v1/inboxes')
        return Response.json({
          id: 'i1',
          name: 'n',
          username: 'u',
          password: PASSWORD,
          replayed: false,
          expiresAt: null,
        });
      if (phase === 'issue' && path === '/v1/keys')
        return Response.json({
          id: 'k1',
          name: 'n',
          fragment: 'mtst_r',
          key: MINTED,
          replayed: false,
          expiresAt: null,
        });
      // A later failure that echoes both — the case the registration exists
      // for, since neither secret was ever sent by this client.
      return new Response(JSON.stringify({ error: `${PASSWORD} ${MINTED}` }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });

  await client.createInbox({ name: 'n' });
  await client.mintRunKey({ name: 'n', expiresIn: 60 });
  phase = 'fail';

  const raised = (await client.listInboxes().then(
    () => null,
    (e: unknown) => e,
  )) as MailstestApiError;
  assert.ok(raised instanceof MailstestApiError);
  assert.ok(!raised.body.includes(PASSWORD), 'the issued password is scrubbed');
  assert.ok(!raised.body.includes(MINTED), 'the minted key is scrubbed');
  assert.ok(raised.body.includes('[redacted]'), 'scrubbed, not dropped');
});

test('a forwarded optional idempotency key type-checks and reaches the wire', async () => {
  // Wrapper and configuration code carries `string | undefined`, which matches
  // neither narrow overload; without the widest one this call would not
  // compile, which is the whole point of the test — its VALUE is that this
  // file type-checks.
  const config: { idempotencyKey?: string } = { idempotencyKey: 'from-config' };
  const absent: { idempotencyKey?: string } = {};
  let sent: Record<string, unknown> | undefined;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_k',
    fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        '{"id":"in_1","name":"n","username":"u","password":"p","replayed":false,"expiresAt":null}',
        { status: 201 },
      );
    },
  });

  await client.createInbox({
    name: 'n',
    idempotencyKey: config.idempotencyKey,
  });
  assert.equal(sent?.idempotencyKey, 'from-config');

  // Absent stays absent on the wire — the create's body is strict, and an
  // explicit undefined must not become a field.
  await client.createInbox({
    name: 'n',
    idempotencyKey: absent.idempotencyKey,
  });
  assert.equal('idempotencyKey' in (sent ?? {}), false);

  // A known absence still narrows to an issuance: `password` is a string here
  // without any check of its own.
  const issued = await client.createInbox({ name: 'n' });
  assert.equal(typeof issued.password, 'string');
});

// --- address-scoped reads (RecipientHandle) ---

const ADDR = 'T-Run+1@Example.com';

function msg(id: string, deliveredTo: string[]) {
  return {
    id,
    senderName: null,
    senderAddress: 'a@b.c',
    subject: 's',
    sizeBytes: 1,
    parseFailed: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-08T00:00:00.000Z',
    pinned: false,
    deliveredTo,
  };
}

function scoped(answer: (url: URL, method: string) => unknown, address = ADDR) {
  const urls: URL[] = [];
  const client = createClient({
    baseUrl: 'http://x/',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      urls.push(u);
      return Response.json(answer(u, init?.method ?? 'GET'));
    }) as typeof fetch,
  });
  return { urls, handle: client.inbox('in_1').recipient(address) };
}

test('a recipient handle names its inbox and address and links the dashboard filtered to it', () => {
  const { handle } = scoped(() => ({}));
  assert.equal(handle.inboxId, 'in_1');
  assert.equal(handle.address, ADDR);
  assert.equal(
    handle.dashboardUrl,
    `http://x/inboxes/in_1?to=${encodeURIComponent(ADDR)}`,
  );
  assert.match(handle.dashboardUrl, /to=T-Run%2B1%40Example\.com$/);
});

test('every scoped request carries to=<address>, a "+" encoded, and the whole-inbox flag never', async () => {
  const { urls, handle } = scoped((u, method) =>
    method === 'DELETE'
      ? { cleared: true, count: 0 }
      : u.pathname.endsWith('/wait')
        ? { timedOut: true, message: null }
        : { messages: [], nextCursor: null },
  );
  await handle.listMessagesPage({ cursor: 'c1' });
  await handle.listMessages();
  await handle.waitForEmail({ timeout: 10 });
  assert.deepEqual(await handle.clear(), { cleared: true, count: 0 });
  assert.equal(urls.length, 4);
  for (const u of urls) {
    assert.equal(u.searchParams.get('to'), ADDR);
    assert.match(u.search, /to=T-Run%2B1%40Example\.com/);
    assert.equal(u.searchParams.has('all'), false);
  }
  assert.equal(urls[0]?.searchParams.get('cursor'), 'c1');
});

test('a scoped read accepts mail delivered to the address in any letter case, and follows pages', async () => {
  const pages = [
    { messages: [msg('m2', ['x@y.z', ADDR.toUpperCase()])], nextCursor: 'n' },
    { messages: [msg('m1', [ADDR.toLowerCase()])], nextCursor: null },
  ];
  const { handle } = scoped(() => pages.shift());
  assert.deepEqual(
    (await handle.listMessages()).map((m) => m.id),
    ['m2', 'm1'],
  );
});

test('a scoped read folds letter case one code point to one code point, as the server scope does', async () => {
  const page = () => ({
    messages: [msg('m1', ['ΑΣ@x.io', 'İNFO@x.io'])],
    nextCursor: null,
  });
  for (const to of ['ασ@x.io', 'info@x.io']) {
    assert.deepEqual(
      (await scoped(page, to).handle.listMessages()).map((m) => m.id),
      ['m1'],
      to,
    );
  }
  for (const to of ['ας@x.io', 'i\u0307nfo@x.io']) {
    await assert.rejects(
      scoped(page, to).handle.listMessages(),
      MailstestScopeError,
      to,
    );
  }
});

test('a scoped list or wait that returns mail not delivered to the address throws MailstestScopeError naming it', async () => {
  const stray = msg('m9', ['someone@else.com']);
  const list = scoped(() => ({ messages: [stray], nextCursor: null }));
  await assert.rejects(list.handle.listMessagesPage(), (err: unknown) => {
    assert.ok(err instanceof MailstestScopeError);
    assert.ok(err.message.includes(ADDR));
    return true;
  });
  const wait = scoped(() => ({ timedOut: false, message: stray }));
  await assert.rejects(
    wait.handle.waitForEmail({ timeout: 1000 }),
    MailstestScopeError,
  );
});

test('the whole-inbox clear sends all=true and no to', async () => {
  const urls: URL[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL) => {
      urls.push(new URL(String(url)));
      return Response.json({ cleared: true, count: 3 });
    }) as typeof fetch,
  });
  await client.inbox('in_1').clear();
  assert.equal(urls[0]?.searchParams.get('all'), 'true');
  assert.equal(urls[0]?.searchParams.has('to'), false);
});

test('an unmarked handle reads unscoped as before', async () => {
  const urls: URL[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL) => {
      urls.push(new URL(String(url)));
      return Response.json({ messages: [], nextCursor: null });
    }) as typeof fetch,
  });
  await client.inbox('in_1').listMessagesPage();
  assert.equal(urls[0]?.search, '');
});

test('the fixture mark makes every unscoped read, wait and clear refuse before a request, and leaves recipient reads alone', async () => {
  const urls: URL[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL) => {
      urls.push(new URL(String(url)));
      return Response.json({ messages: [], nextCursor: null });
    }) as typeof fetch,
  });
  const inbox = client.inbox('in_1');
  markFixtureHandle(inbox);
  await assert.rejects(inbox.listMessagesPage(), MailstestScopeError);
  await assert.rejects(inbox.listMessages(), MailstestScopeError);
  await assert.rejects(inbox.waitForEmail(), MailstestScopeError);
  await assert.rejects(inbox.clear(), MailstestScopeError);
  assert.equal(urls.length, 0);
  await inbox.recipient(ADDR).listMessages();
  assert.equal(urls.length, 1);
  // another handle of the same inbox is not the fixture's
  await client.inbox('in_1').listMessages();
  assert.equal(urls.length, 2);
});

test('getLinks and getCodes read the one detail route and compute locally', async () => {
  const urls: string[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async (input) => {
      urls.push(String(input));
      return Response.json({
        id: 'm_1',
        senderName: null,
        senderAddress: 'a@x.example',
        subject: 'Code 111222',
        recipients: { to: ['t@example.com'], cc: [] },
        deliveredTo: ['t@example.com'],
        date: null,
        messageId: null,
        sizeBytes: 10,
        parseFailed: false,
        expiresAt: '2030-01-01T00:00:00.000Z',
        pinned: false,
        text: 'Your code is 482913. See https://a.example/t.',
        html: '<a href="https://a.example/v?a=1&amp;b=2">go</a>',
        headers: [],
        attachments: [],
      });
    },
  });
  const inbox = client.inbox('in_1');
  assert.deepEqual(await inbox.getLinks('m_1'), {
    links: [
      { url: 'https://a.example/v?a=1&b=2', source: 'html' },
      { url: 'https://a.example/t', source: 'text' },
    ],
  });
  assert.deepEqual(await inbox.getCodes('m_1', /\b(\d{6})\b/), {
    codes: [
      { value: '111222', source: 'subject' },
      { value: '482913', source: 'text' },
    ],
  });
  assert.deepEqual(urls, [
    'http://x/v1/inboxes/in_1/messages/m_1',
    'http://x/v1/inboxes/in_1/messages/m_1',
  ]);
});

test('getLinks and getCodes throw on a message that was not decoded, and answer empty lists for a decoded one with no text or HTML part', async () => {
  const partless = {
    id: 'm_1',
    senderName: null,
    senderAddress: null,
    subject: null,
    recipients: { to: ['t@example.com'], cc: [] },
    deliveredTo: ['t@example.com'],
    date: null,
    messageId: null,
    sizeBytes: 10,
    parseFailed: false,
    expiresAt: '2030-01-01T00:00:00.000Z',
    pinned: false,
    text: null,
    html: null,
    headers: [],
    attachments: [],
  };
  let detail: Record<string, unknown> = { ...partless, undecoded: true };
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => Response.json(detail),
  });
  const inbox = client.inbox('in_1');
  const notDecoded = {
    name: 'Error',
    message: 'email not decoded, use raw (message m_1)',
  };
  await assert.rejects(inbox.getLinks('m_1'), notDecoded);
  await assert.rejects(inbox.getCodes('m_1', /\d+/), notDecoded);
  detail = { ...partless, undecoded: true, rawOnly: true };
  await assert.rejects(inbox.getLinks('m_1'), notDecoded);
  await assert.rejects(inbox.getCodes('m_1', /\d+/), notDecoded);
  detail = partless;
  assert.deepEqual(await inbox.getLinks('m_1'), { links: [] });
  assert.deepEqual(await inbox.getCodes('m_1', /\d+/), { codes: [] });
});

// --- User-Agent ---

test('every verb names the SDK in exactly one User-Agent: the package version and the Node major', async () => {
  const { version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const expected = `mailstest-playwright/${version} node/${process.versions.node.split('.')[0]}`;
  const detail = {
    id: 'm_1',
    senderName: null,
    senderAddress: 'a@b.c',
    subject: 's',
    recipients: { to: [ADDR], cc: [] },
    deliveredTo: [ADDR],
    date: null,
    messageId: null,
    sizeBytes: 1,
    parseFailed: false,
    expiresAt: '2026-01-08T00:00:00.000Z',
    pinned: false,
    text: 'x',
    html: null,
    headers: [],
    attachments: [],
  };
  const limits = {
    ring: 100,
    retentionDays: 7,
    inboxes: 1,
    maxMessageBytes: 1,
  };
  const answer = (path: string, method: string): unknown => {
    if (path === '/v1/inboxes')
      return method === 'GET'
        ? { inboxes: [], limits }
        : {
            id: 'in_1',
            name: 'n',
            username: 'u',
            password: 'p',
            replayed: false,
            expiresAt: null,
          };
    if (path === '/v1/inboxes/in_1') return { deleted: true };
    if (path === '/v1/keys')
      return {
        id: 'k_1',
        name: 'n',
        fragment: 'f',
        expiresAt: null,
        key: 'mk',
        replayed: false,
      };
    if (path === '/v1/keys/k_1') return { revoked: true };
    if (path.endsWith('/wait'))
      return { timedOut: false, message: msg('m_1', [ADDR]) };
    if (path.endsWith('/messages'))
      return method === 'GET'
        ? { messages: [msg('m_1', [ADDR])], nextCursor: null }
        : { cleared: true, count: 0 };
    if (path.endsWith('/m_1/raw')) return 'raw';
    if (method === 'DELETE') return { deleted: true };
    if (method === 'PATCH') return { id: 'm_1', pinned: true };
    return detail;
  };
  let seen: (string | null)[] = [];
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'k',
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get('user-agent'));
      return Response.json(
        answer(new URL(String(url)).pathname, init?.method ?? 'GET'),
      );
    }) as typeof fetch,
  });
  const inbox = client.inbox('in_1');
  const recipient = inbox.recipient(ADDR);
  const verbs: Record<string, () => Promise<unknown>> = {
    listInboxes: () => client.listInboxes(),
    createInbox: () => client.createInbox({ name: 'n' }),
    deleteInbox: () => client.deleteInbox('in_1', { confirmName: 'n' }),
    mintRunKey: () => client.mintRunKey({ name: 'n', expiresIn: 60 }),
    revokeRunKey: () => client.revokeRunKey('k_1'),
    listMessagesPage: () => inbox.listMessagesPage(),
    listMessages: () => inbox.listMessages(),
    getMessage: () => inbox.getMessage('m_1'),
    getLinks: () => inbox.getLinks('m_1'),
    getCodes: () => inbox.getCodes('m_1', /\d+/),
    getRaw: () => inbox.getRaw('m_1'),
    clear: () => inbox.clear(),
    deleteMessage: () => inbox.deleteMessage('m_1'),
    setPinned: () => inbox.setPinned('m_1', true),
    waitForEmail: () => inbox.waitForEmail({ timeout: 1_000 }),
    'recipient.listMessagesPage': () => recipient.listMessagesPage(),
    'recipient.listMessages': () => recipient.listMessages(),
    'recipient.waitForEmail': () => recipient.waitForEmail({ timeout: 1_000 }),
    'recipient.clear': () => recipient.clear(),
  };
  for (const [verb, call] of Object.entries(verbs)) {
    seen = [];
    await call();
    assert.ok(seen.length > 0, `${verb} sent no request`);
    for (const ua of seen) assert.equal(ua, expected, verb);
  }
});

// A 429 that only asks for time (rate-limited, too-many-waits) is sent again
// once after Retry-After; the timer is the mocked one, ticked by the test.
const refused = (retryAfter?: string, slug = 'rate-limited') =>
  new Response(`{"error":"${slug}"}`, {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });
const limits = { ring: 1, retentionDays: 1, inboxes: 1, maxMessageBytes: 1 };
const empty = () => Response.json({ inboxes: [], limits });

async function settleAfter<T>(p: Promise<T>, ms: number): Promise<T> {
  await new Promise((r) => setImmediate(r));
  mock.timers.tick(ms);
  return p;
}

test('a read that meets one 429 retries once after Retry-After and answers', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const answers = [refused('3'), empty()];
    let calls = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => answers[calls++] as Response,
    });
    const p = client.listInboxes();
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(2_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1, 'not before Retry-After');
    assert.deepEqual(await settleAfter(p, 1), []);
    assert.equal(calls, 2);
  } finally {
    mock.timers.reset();
  }
});

test('a second 429 is raised, with its Retry-After parsed', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let calls = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => {
        calls++;
        return refused('2');
      },
    });
    const assertion = assert.rejects(
      settleAfter(client.listInboxes(), 10_000),
      (err: unknown) => {
        assert.ok(err instanceof MailstestApiError);
        assert.equal(err.status, 429);
        assert.equal(err.retryAfterMs, 2_000);
        return true;
      },
    );
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(10_000);
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(10_000);
    await assertion;
    assert.equal(calls, 2);
  } finally {
    mock.timers.reset();
  }
});

test('a 429 without Retry-After retries after 1 s; an HTTP-date Retry-After reads as none', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const answers = [refused('Wed, 21 Oct 2026 07:28:00 GMT'), empty()];
    let calls = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => answers[calls++] as Response,
    });
    const p = client.listInboxes();
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(999);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    assert.deepEqual(await settleAfter(p, 1), []);
  } finally {
    mock.timers.reset();
  }
});

test('wait-budget-exhausted is raised at once by every verb: one request, no pause', async () => {
  let calls = 0;
  const client = createClient({
    baseUrl: 'http://x',
    apiKey: 'mtst_api_secret',
    fetchImpl: async () => {
      calls++;
      return refused('600', 'wait-budget-exhausted');
    },
  });
  await assert.rejects(client.listInboxes(), (err: unknown) => {
    assert.ok(err instanceof MailstestApiError);
    assert.equal(err.status, 429);
    return true;
  });
  assert.equal(calls, 1);
});

test("the teardown clear retries a 429 inside its own timeout: the pause ends with the caller's signal, the 429 its cause", async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let calls = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => {
        calls++;
        return refused('10');
      },
    });
    const ac = new AbortController();
    const clear = client
      .inbox('in_1')
      .recipient('a@example.com')
      .clear({ signal: ac.signal });
    const assertion = assert.rejects(clear, (err: unknown) => {
      assert.ok(err instanceof MailstestApiError);
      assert.equal(err.status, 0, "the caller's own end, never a 429");
      assert.ok(err.cause instanceof MailstestApiError, 'the 429 is its cause');
      assert.equal(err.cause.status, 429, 'the cause is the paced 429');
      return true;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    ac.abort();
    await assertion;
    assert.equal(calls, 1, 'no second request after the signal');
  } finally {
    mock.timers.reset();
  }
});

test('the clear that meets one 429 inside its timeout is sent again and clears', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const answers = [refused('1'), Response.json({ cleared: true, count: 2 })];
    let calls = 0;
    const client = createClient({
      baseUrl: 'http://x',
      apiKey: 'mtst_api_secret',
      fetchImpl: async () => answers[calls++] as Response,
    });
    const p = client
      .inbox('in_1')
      .recipient('a@example.com')
      .clear({ signal: new AbortController().signal });
    assert.deepEqual(await settleAfter(p, 1_000), { cleared: true, count: 2 });
    assert.equal(calls, 2);
  } finally {
    mock.timers.reset();
  }
});
