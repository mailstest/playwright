import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient, expect } from './index.js';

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
