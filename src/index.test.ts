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
