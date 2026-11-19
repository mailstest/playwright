import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineConfig } from '@playwright/test';
import { MailstestApiError, MailstestScopeError } from './client.js';
import {
  composeAddress,
  DEFAULT_ADDRESS_DOMAIN,
  FIXTURE_TIMEOUT_MS,
  type MailstestConfig,
  MailstestConfigError,
  type MailstestOptions,
  MailstestTeardownError,
  provisionRun,
  RUN_ACT_TIMEOUT_MS,
  teardownRun,
} from './fixtures.js';

const KEY = 'mtst_api_durable_secret';

interface Call {
  method: string;
  url: URL;
  auth: string;
}

/**
 * A scripted transport: every call is recorded, and `answer` says what it
 * gets. The default answer is the success of a scoped clear.
 */
function transport(
  answer: (call: Call) => Response | 'hang' = () =>
    Response.json({ cleared: true, count: 2 }),
) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = {
      method: init?.method ?? 'GET',
      url: new URL(String(url)),
      auth: String(headers.authorization ?? '').replace('Bearer ', ''),
    };
    calls.push(call);
    const scripted = answer(call);
    if (scripted === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      });
    }
    return scripted;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

/** Every string a reporter could print from `value`, nested fields and non-enumerable error fields included. */
function serializeDeep(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return String(value);
  if (typeof value !== 'object') return String(value);
  const parts: string[] = [];
  if (value instanceof Error) {
    parts.push(value.name, value.message, String(value.stack));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    parts.push(
      key,
      serializeDeep((value as Record<string, unknown>)[key], depth + 1),
    );
  }
  if (Array.isArray(value)) {
    for (const item of value) parts.push(serializeDeep(item, depth + 1));
  }
  return parts.join(' ');
}

function configWith(extra: Partial<MailstestConfig> = {}): MailstestConfig {
  return {
    baseUrl: 'http://sut.test',
    apiKey: KEY,
    inboxId: 'inbox-1',
    ...extra,
  };
}

const notFoundJson = () =>
  Response.json({ error: 'not-found' }, { status: 404 });

test('setup sends no request and yields a frozen run of the inbox and an address', async () => {
  const { calls, fetchImpl } = transport();
  const { run } = await provisionRun(
    configWith(),
    { name: 'a test' },
    fetchImpl,
  );
  assert.equal(calls.length, 0);
  assert.equal(run.inbox.id, 'inbox-1');
  assert.match(run.address, /^t-a-test-[0-9a-f]{10}@example\.com$/);
  assert.ok(Object.isFrozen(run));
  assert.deepEqual(Object.keys(run).sort(), ['address', 'inbox']);
});

test('composeAddress folds the title to a slug, cuts it, and keeps the local part within 64 characters', () => {
  const slug = (title: string) =>
    composeAddress(title).replace(/^t-(.*)-[0-9a-f]{10}@example\.com$/, '$1');
  assert.equal(
    slug('Signup sends: Confirmation!'),
    'signup-sends-confirmation',
  );
  assert.equal(slug('Café Ünïcode'), 'cafe-unicode');
  assert.equal(slug('  --a  b--  '), 'a-b');
  assert.equal(slug(''), 'test');
  assert.equal(slug('日本語'), 'test');
  assert.equal(slug(`${'x'.repeat(50)} yyy`), 'x'.repeat(50));
  const long = composeAddress('x'.repeat(200));
  assert.equal(long.split('@')[0]?.length, 64);
  assert.match(long, /^t-x{51}-[0-9a-f]{10}@example\.com$/);
});

test('two addresses composed from one title differ', () => {
  assert.notEqual(composeAddress('same'), composeAddress('same'));
});

test('addressDomain defaults to example.com and is overridden by the config', async () => {
  assert.equal(DEFAULT_ADDRESS_DOMAIN, 'example.com');
  const { fetchImpl } = transport();
  const { run } = await provisionRun(
    configWith({ addressDomain: 'example.org' }),
    { name: 't' },
    fetchImpl,
  );
  assert.match(run.address, /@example\.org$/);
});

test('an unconfigured fixture fails before any request, naming the option', async () => {
  const { calls, fetchImpl } = transport();
  const refused = (config: unknown, option: RegExp) =>
    assert.rejects(
      provisionRun(config as MailstestConfig, { name: 't' }, fetchImpl),
      (err: unknown) =>
        err instanceof MailstestConfigError && option.test(err.message),
    );
  await refused(undefined, /mailstestConfig/);
  await refused(configWith({ baseUrl: '' }), /baseUrl/);
  await refused(configWith({ apiKey: '' }), /apiKey/);
  await refused(configWith({ inboxId: '' }), /inboxId/);
  assert.equal(calls.length, 0);
});

test('teardown sends exactly one request: the scoped clear of the address, carrying the key and a "+" intact', async () => {
  const { calls, fetchImpl } = transport();
  const provisioned = await provisionRun(
    configWith({ addressDomain: 'example.org' }),
    { name: 'plus' },
    fetchImpl,
  );
  await teardownRun(provisioned);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call?.method, 'DELETE');
  assert.equal(call?.url.pathname, '/v1/inboxes/inbox-1/messages');
  assert.equal(call?.url.searchParams.get('to'), provisioned.run.address);
  assert.equal(call?.url.searchParams.has('all'), false);
  assert.equal(call?.auth, KEY);
});

test('a "+" address reaches every query encoded, not as a space', async () => {
  const { calls, fetchImpl } = transport(() =>
    Response.json({ timedOut: true, message: null }),
  );
  const { run } = await provisionRun(configWith(), { name: 't' }, fetchImpl);
  const plus = 'a+b@example.com';
  await run.inbox.recipient(plus).waitForEmail({ timeout: 10 });
  assert.match(calls[0]?.url.search ?? '', /to=a%2Bb%40example\.com/);
  assert.equal(calls[0]?.url.searchParams.get('to'), plus);
});

test('a teardown that never gets an answer is bounded and raises naming the clear', async () => {
  const { fetchImpl } = transport(() => 'hang');
  const provisioned = await provisionRun(
    configWith(),
    { name: 't' },
    fetchImpl,
  );
  const started = Date.now();
  await assert.rejects(
    teardownRun(provisioned, { actTimeoutMs: 50 }),
    (err: unknown) =>
      err instanceof MailstestTeardownError &&
      /clear/i.test(err.failures[0]?.act ?? ''),
  );
  assert.ok(Date.now() - started < 2000);
});

test('teardown outcomes: 401 and a JSON not-found are done; a bare 404, a 5xx and a transport failure raise', async () => {
  const outcome = async (answer: () => Response) => {
    const { fetchImpl } = transport(answer);
    const provisioned = await provisionRun(
      configWith(),
      { name: 't' },
      fetchImpl,
    );
    return teardownRun(provisioned).then(
      () => 'done',
      (err: unknown) => err,
    );
  };
  assert.equal(
    await outcome(() =>
      Response.json({ error: 'unauthenticated' }, { status: 401 }),
    ),
    'done',
  );
  assert.equal(await outcome(notFoundJson), 'done');

  for (const answer of [
    () => new Response('Not Found', { status: 404 }),
    () => Response.json({ error: 'other' }, { status: 404 }),
    () => Response.json({ error: 'boom' }, { status: 500 }),
    () => Response.json({ error: 'forbidden' }, { status: 403 }),
  ]) {
    const err = await outcome(answer);
    assert.ok(err instanceof MailstestTeardownError, 'raises');
    assert.match(err.failures[0]?.act ?? '', /clear/i);
    assert.ok(err.failures[0]?.error instanceof MailstestApiError);
  }

  const { fetchImpl } = transport(() => {
    throw new Error(`connect refused with Bearer ${KEY}`);
  });
  const provisioned = await provisionRun(
    configWith(),
    { name: 't' },
    fetchImpl,
  );
  await assert.rejects(teardownRun(provisioned), MailstestTeardownError);
});

test('the fixture handle refuses an unscoped list, wait and clear before any request, naming to', async () => {
  const { calls, fetchImpl } = transport();
  const { run } = await provisionRun(configWith(), { name: 't' }, fetchImpl);
  const refusal = (err: unknown) =>
    err instanceof MailstestScopeError &&
    /to/.test(err.message) &&
    /recipient/.test(err.message);
  await assert.rejects(run.inbox.listMessagesPage(), refusal);
  await assert.rejects(run.inbox.listMessages(), refusal);
  await assert.rejects(run.inbox.waitForEmail({ timeout: 10 }), refusal);
  await assert.rejects(run.inbox.clear(), refusal);
  assert.equal(calls.length, 0);
});

test('the fixture handle still reads through its address', async () => {
  const { calls, fetchImpl } = transport(() =>
    Response.json({ messages: [], nextCursor: null }),
  );
  const { run } = await provisionRun(configWith(), { name: 't' }, fetchImpl);
  assert.deepEqual(await run.inbox.recipient(run.address).listMessages(), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url.searchParams.get('to'), run.address);
});

test('a test replacing the handle s methods cannot redirect the teardown', async () => {
  const { calls, fetchImpl } = transport();
  const provisioned = await provisionRun(
    configWith(),
    { name: 't' },
    fetchImpl,
  );
  const handle = provisioned.run.inbox as unknown as Record<string, unknown>;
  handle.recipient = () => ({
    clear: async () => ({ cleared: true, count: 0 }),
  });
  await teardownRun(provisioned);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url.searchParams.get('to'), provisioned.address);
});

test('no error the fixture composes carries the key', async () => {
  const { fetchImpl } = transport(
    () =>
      new Response(`echo Bearer ${KEY}`, {
        status: 500,
      }),
  );
  const provisioned = await provisionRun(
    configWith(),
    { name: 't' },
    fetchImpl,
  );
  const err = await teardownRun(provisioned).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(err instanceof MailstestTeardownError);
  assert.ok(!serializeDeep(err).includes(KEY));
  assert.match(serializeDeep(err), /\[redacted\]/);
});

test('the fixture timeout covers setup and one bounded teardown', () => {
  assert.equal(FIXTURE_TIMEOUT_MS, 2 * RUN_ACT_TIMEOUT_MS);
});

test('the documented Playwright configuration compiles as written', () => {
  // A `defineConfig` types its own `use` block, and a fixture declared in
  // another module does not widen it — so the reference's form carries the
  // generic. This is a COMPILE-time claim: the lane's typecheck is what fails
  // if the exported option shape stops matching what a suite must write.
  const config = defineConfig<MailstestOptions>({
    use: {
      mailstestConfig: {
        baseUrl: 'https://sut.test',
        apiKey: KEY,
        inboxId: 'inbox-1',
        addressDomain: 'example.org',
      },
    },
  });
  assert.equal(config.use?.mailstestConfig?.baseUrl, 'https://sut.test');
});
