// Which test keeps its mail, decided by the real Playwright runner: only it
// sets a test's status and orders its hooks and fixtures, so a suite is written
// to a temporary folder and run in a process of its own, against a local server
// that counts each address's clears. No browser and no network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const KEY = 'mtst_api_durable_secret';
const require = createRequire(import.meta.url);

/** The suite. Each title is its address's slug, so a clear names the test it followed. */
const SUITE = `
import { expect, test as base } from ${JSON.stringify(pathToFileURL(require.resolve('@playwright/test')).href.replace(/index\.js$/, 'index.mjs'))};
import { mailstestFixtures } from ${JSON.stringify(new URL('./fixtures.ts', import.meta.url).href)};

const hang = () => new Promise(() => {});
const config = { baseUrl: process.env.SUT_URL, apiKey: '${KEY}', inboxId: 'inbox-1' };
const test = base.extend(mailstestFixtures).extend({
  // an auto fixture is set up before \`mailstest\`, so torn down after it
  earlier: [async ({}, use, testInfo) => {
    await use();
    if (testInfo.title === 'earlier fixture failed') throw new Error('the earlier fixture');
  }, { auto: true }],
  // set up after \`mailstest\`, so torn down before it
  built: async ({ mailstest }, use) => {
    await use(mailstest.address);
    throw new Error('the later fixture');
  },
});
test.use({ mailstestConfig: config });

test('passed', async ({ mailstest }) => {});
test('assertion failed', async ({ mailstest }) => { expect(1).toBe(2); });
test('soft assertion failed', async ({ mailstest }) => { expect.soft(1).toBe(2); });
test('failed as expected', async ({ mailstest }) => { test.fail(); expect(1).toBe(2); });
test('passed against test fail', async ({ mailstest }) => { test.fail(); });
test('skipped inside', async ({ mailstest }) => { test.skip(); });
test('soft failed then skipped', async ({ mailstest }) => { expect.soft(1).toBe(2); test.skip(); });
test('later fixture failed', async ({ built }) => {});
test('earlier fixture failed', async ({ mailstest }) => {});

test.describe(() => {
  test.beforeEach(({ mailstest }) => { throw new Error('beforeEach'); });
  test('before each failed', async ({ mailstest }) => {});
});
test.describe(() => {
  test.afterEach(() => { throw new Error('afterEach'); });
  test('after each failed', async ({ mailstest }) => {});
});
// only what hangs on purpose has a short timeout, so a slow machine times out nothing else
test.describe(() => {
  test.describe.configure({ timeout: 1000 });
  test('timed out', async ({ mailstest }) => { await hang(); });
});
test.describe(() => {
  test.describe.configure({ timeout: 1000 });
  test.afterEach(hang);
  test('after each timed out', async ({ mailstest }) => {});
});
test.describe(() => {
  test.afterAll(() => { throw new Error('afterAll'); });
  test('after all failed', async ({ mailstest }) => {});
});
test.describe(() => {
  test.describe.configure({ retries: 1 });
  test('failed then passed', async ({ mailstest }, testInfo) => {
    testInfo.annotations.push({ type: 'address', description: mailstest.address });
    expect(testInfo.retry).toBe(1);
  });
});
test.describe(() => {
  test.use({ mailstestConfig: { ...config, keepOnFailure: true } });
  test('keep on and passed', async ({ mailstest }) => {});
  test('keep on and failed', async ({ mailstest }) => { expect(1).toBe(2); });
});
test.describe(() => {
  test.use({ mailstestConfig: { ...config, keepOnFailure: false } });
  test('keep off and passed', async ({ mailstest }) => {});
  test('keep off and failed', async ({ mailstest }) => { expect(1).toBe(2); });
  test.describe(() => {
    test.describe.configure({ timeout: 1000 });
    test('keep off and timed out', async ({ mailstest }) => { await hang(); });
  });
});
`;

interface Outcome {
  /** Each attempt's status as the runner reported it. */
  statuses: string[];
  /** Requests that named the test's address. */
  requests: string[];
}
const outcomes = new Map<string, Outcome>();
/** Every request the server got, with the address it named. */
const seen: { to: string; slug: string; request: string }[] = [];
/** The address each attempt of `failed then passed` had, in order. */
let retried: (string | undefined)[] = [];
let dir: string;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'keep-on-failure-'));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://sut.test');
    const to = url.searchParams.get('to') ?? '';
    seen.push({
      to,
      slug: to.match(/^t-(.+)-[0-9a-f]{10}@example\.com$/)?.[1] ?? to,
      request: `${req.method} ${url.pathname}`,
    });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ cleared: true, count: 1 }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'suite.spec.mjs'), SUITE);
  writeFileSync(
    join(dir, 'playwright.config.mjs'),
    'export default { outputDir: "results", retries: 0, timeout: 30_000, workers: 4, fullyParallel: true, reporter: [["json", { outputFile: "report.json" }]] };',
  );
  const run = spawn(
    process.execPath,
    [require.resolve('@playwright/test/cli'), 'test'],
    {
      cwd: dir,
      env: { ...process.env, SUT_URL: `http://127.0.0.1:${port}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let printed = '';
  for (const out of [run.stdout, run.stderr])
    out.on('data', (chunk) => {
      printed += chunk;
    });
  await once(run, 'close');
  server.close();

  interface Result {
    status: string;
    annotations: { type: string; description?: string }[];
  }
  interface Suite {
    suites?: Suite[];
    specs?: { title: string; tests: { results: Result[] }[] }[];
  }
  const report = JSON.parse(
    readFileSync(join(dir, 'report.json'), 'utf8'),
  ) as Suite & { errors: unknown[] };
  assert.deepEqual(report.errors, [], printed);
  const walk = (suite: Suite): void => {
    for (const { title, tests } of suite.specs ?? []) {
      const results = tests.flatMap((t) => t.results);
      outcomes.set(title, {
        statuses: results.map((r) => r.status),
        requests: seen
          .filter((s) => s.slug === title.replaceAll(' ', '-'))
          .map((s) => s.request),
      });
      if (title === 'failed then passed')
        retried = results.map(
          (r) => r.annotations.find((a) => a.type === 'address')?.description,
        );
    }
    for (const inner of suite.suites ?? []) walk(inner);
  };
  walk(report);
  // no request went out that no test accounts for
  assert.equal(
    [...outcomes.values()].flatMap((o) => o.requests).length,
    seen.length,
    JSON.stringify(seen),
  );
});

after(() => rmSync(dir, { recursive: true, force: true }));

const CLEAR = 'DELETE /v1/inboxes/inbox-1/messages';
const kept = (...statuses: string[]): Outcome => ({ statuses, requests: [] });
const cleared = (...statuses: string[]): Outcome => ({
  statuses,
  requests: [CLEAR],
});

const EXPECTED: Record<string, Outcome> = {
  passed: cleared('passed'),
  'assertion failed': kept('failed'),
  'soft assertion failed': kept('failed'),
  'timed out': kept('timedOut'),
  'failed as expected': cleared('failed'),
  'passed against test fail': kept('passed'),
  'skipped inside': cleared('skipped'),
  'soft failed then skipped': kept('failed'),
  'before each failed': kept('failed'),
  'after each failed': kept('failed'),
  'after each timed out': kept('timedOut'),
  // which attempt's address the one clear named is the last test below
  'failed then passed': cleared('failed', 'passed'),
  'later fixture failed': kept('failed'),
  // a failure that comes after the teardown is not seen
  'earlier fixture failed': cleared('failed'),
  'after all failed': cleared('failed'),
  'keep on and passed': cleared('passed'),
  'keep on and failed': kept('failed'),
  'keep off and passed': cleared('passed'),
  'keep off and failed': cleared('failed'),
  'keep off and timed out': cleared('timedOut'),
};

test('the suite ran every test the table names, and no other', () => {
  assert.deepEqual([...outcomes.keys()].sort(), Object.keys(EXPECTED).sort());
});

for (const [title, expected] of Object.entries(EXPECTED))
  test(`${title}: ${expected.requests.length === 0 ? 'the mail is kept, no request sent' : 'one clear'}`, () => {
    assert.deepEqual(outcomes.get(title), expected);
  });

test('failed then passed: each attempt has an address of its own, the failed one keeps its mail and the passed one clears its own', () => {
  const [failed, passed] = retried;
  assert.equal(retried.length, 2);
  assert.ok(failed && passed, 'both attempts reported an address');
  assert.notEqual(failed, passed);
  const requestsOf = (address: string) =>
    seen.filter((s) => s.to === address).map((s) => s.request);
  assert.deepEqual(requestsOf(failed), []);
  assert.deepEqual(requestsOf(passed), [CLEAR]);
});
