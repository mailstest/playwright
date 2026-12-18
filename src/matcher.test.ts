import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  InboxHandle,
  MessageDetail,
  MessageSummary,
  WaitResult,
} from './client.js';
import { MailstestApiError, MailstestScopeError } from './client.js';
import { receiveEmail } from './matcher.js';
import { markFixtureHandle } from './scope.js';

const unusedRecipient = (): never => {
  throw new Error('unused — no criterion names `to`');
};

/** The message of the error a check the timeout ended first throws. */
const cut = (why: string, timeout = 5_000) =>
  `mailstest: toReceiveEmail did not finish its check within the ${timeout} ms timeout: ${why}`;
/**
 * How a check ended: its error's message, else 'passed' or 'no match'. Compared with
 * assert.equal, so a wrong ending fails on the test's own line (assert.rejects would
 * report the thrown error's line instead).
 */
const ending = (check: Promise<{ pass: boolean }>) =>
  check.then(
    (o) => (o.pass ? 'passed' : 'no match'),
    (err: Error) => err.message,
  );

function summary(id: string, subject: string): MessageSummary {
  return {
    id,
    senderName: null,
    senderAddress: 'a@b.c',
    subject,
    sizeBytes: 1,
    parseFailed: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-08T00:00:00.000Z',
    pinned: false,
    deliveredTo: [],
  };
}

function detail(id: string): MessageDetail {
  return {
    id,
    senderName: null,
    senderAddress: 'a@b.c',
    subject: 'match',
    recipients: { to: [], cc: [] },
    date: null,
    messageId: null,
    sizeBytes: 1,
    parseFailed: false,
    text: 'no body criterion match here',
    html: null,
    headers: [],
    attachments: [],
    expiresAt: '2026-01-08T00:00:00.000Z',
    pinned: false,
    deliveredTo: [],
  };
}

// Only listMessagesPage/getMessage/waitForEmail are exercised by
// receiveEmail — getMessage is never expected to be called since no test
// here sets bodyContains (fullMatch skips the detail fetch entirely in that
// case). `listMessages` wraps its whole answer as a single page (nextCursor
// null); receiveEmail no longer calls it directly.
function fakeInbox(overrides: {
  listMessages: () => Promise<MessageSummary[]>;
  waitForEmail?: (options?: {
    timeout?: number;
    since?: string;
  }) => Promise<WaitResult>;
}): InboxHandle {
  return {
    id: 'in_1',
    recipient: unusedRecipient,
    async listMessagesPage() {
      return { messages: await overrides.listMessages(), nextCursor: null };
    },
    async listMessages() {
      throw new Error('unused — receiveEmail pages via listMessagesPage');
    },
    async getMessage(): Promise<MessageDetail> {
      throw new Error(
        'getMessage should not be called — no bodyContains criterion',
      );
    },
    async getLinks() {
      throw new Error('unused');
    },
    async getCodes() {
      throw new Error('unused');
    },
    async getRaw() {
      throw new Error('unused');
    },
    async clear() {
      throw new Error('unused');
    },
    async deleteMessage() {
      throw new Error('unused');
    },
    async setPinned() {
      throw new Error('unused');
    },
    waitForEmail:
      overrides.waitForEmail ??
      (async () => {
        throw new Error(
          'waitForEmail should not be called on the non-race path',
        );
      }),
    redactSecrets: (text) => text,
  };
}

test('a handle configured to redact a token scrubs it out of a message built from an observed subject', async () => {
  const token = 'mtst_api_leaked';
  const leaked = summary('m1', `hello ${token} world`);
  const inbox: InboxHandle = {
    ...fakeInbox({
      async listMessages() {
        return [leaked];
      },
      async waitForEmail() {
        return { timedOut: true, message: null };
      },
    }),
    redactSecrets: (text) => text.split(token).join('[redacted]'),
  };

  const outcome = await receiveEmail(
    inbox,
    { subject: 'never matches' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, false);
  const message = outcome.pass
    ? ''
    : `observed instead: ${outcome.observed.map((m) => `"${m.subject}"`).join(', ')}`;
  assert.ok(
    message.includes(token),
    'sanity: the composed message carries the token before redaction',
  );
  assert.equal(
    inbox.redactSecrets(message),
    'observed instead: "hello [redacted] world"',
  );
});

test('an empty-inbox wait race reconciles the full backlog instead of trusting the single arrival', async () => {
  const msg1 = summary('m1', 'match'); // oldest, matches, arrived first in the race window
  const msg2 = summary('m2', 'other'); // newer, non-matching, is what waitForEmail hands back

  let listCalls = 0;
  let waitCalls = 0;
  const inbox = fakeInbox({
    async listMessages() {
      listCalls += 1;
      if (listCalls === 1) return []; // initial scan: empty
      return [msg2, msg1]; // reconcile scan: newest-first
    },
    async waitForEmail() {
      waitCalls += 1;
      return { timedOut: false, message: msg2 };
    },
  });

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'm1');
  assert.equal(listCalls, 2);
  assert.equal(waitCalls, 1);
});

test('a matching arrival gone from the backlog by reconcile time (cleared/evicted) still passes', async () => {
  const msg = summary('m1', 'match');

  let listCalls = 0;
  const inbox = fakeInbox({
    async listMessages() {
      listCalls += 1;
      return []; // initial scan AND reconcile: the message is already gone
    },
    async waitForEmail() {
      return { timedOut: false, message: msg };
    },
  });

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'm1');
  assert.equal(listCalls, 2);
});

test('a message already present at the initial scan passes immediately, no wait call', async () => {
  const msgA = summary('mA', 'match');
  const inbox = fakeInbox({
    async listMessages() {
      return [msgA];
    },
  });

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'mA');
});

test('a non-empty inbox waits from its tip, skips a non-matching arrival, and carries that arrival as the next cursor', async () => {
  const arrivals = [summary('m2', 'other'), summary('m3', 'match')];
  const sinces: Array<string | undefined> = [];
  const inbox = fakeInbox({
    async listMessages() {
      return [summary('m1', 'old')];
    },
    async waitForEmail(options) {
      sinces.push(options?.since);
      return { timedOut: false, message: arrivals.shift() ?? null };
    },
  });

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'm3');
  assert.deepEqual(
    sinces,
    ['m1', 'm2'],
    'the wait starts at the tip, then at the arrival it skipped',
  );
});

test('the deadline spans the initial scan — a scan that runs past it stops without ever waiting, and throws did not finish under both forms', async () => {
  // The matcher's clock is injected, not mocked: `node:test`'s timer mock
  // fakes `Date` and the matcher keeps its deadline on `performance.now()`
  // (monotonic, so a host's wall-clock step cannot cut a caller's wait
  // short). Driving the seam is also what lets this test advance time
  // exactly where it means to — inside the body read.
  let clock = 0;
  const now = () => clock;
  {
    // All three summaries pass summaryMatches (subject 'match'), so each
    // candidate reaches the bodyContains check and calls getMessage.
    const candidates = [
      summary('m3', 'match'),
      summary('m2', 'match'),
      summary('m1', 'match'),
    ]; // newest-first
    let getMessageCalls = 0;
    let waitCalls = 0;
    const inbox: InboxHandle = {
      id: 'in_1',
      recipient: unusedRecipient,
      async listMessagesPage() {
        return { messages: candidates, nextCursor: null };
      },
      async listMessages() {
        throw new Error('unused');
      },
      async getMessage(messageId: string) {
        getMessageCalls += 1;
        // Advance the clock past the deadline while "reading" the first
        // candidate's body — the next loop iteration must see it.
        clock += 10_000;
        return detail(messageId);
      },
      async getLinks() {
        throw new Error('unused');
      },
      async getCodes() {
        throw new Error('unused');
      },
      async getRaw() {
        throw new Error('unused');
      },
      async clear() {
        throw new Error('unused');
      },
      async deleteMessage() {
        throw new Error('unused');
      },
      async setPinned() {
        throw new Error('unused');
      },
      async waitForEmail() {
        waitCalls += 1;
        throw new Error(
          'waitForEmail should not be called — the deadline was already exceeded during the initial scan',
        );
      },
      redactSecrets: (text) => text,
    };

    for (const isNot of [false, true]) {
      clock = 0;
      getMessageCalls = 0;
      const initialWalk = receiveEmail(
        inbox,
        { subject: 'match', bodyContains: 'never present' },
        { timeout: 5_000, now, isNot },
      );
      assert.equal(
        await ending(initialWalk),
        cut('the walk stopped with messages unchecked'),
      );
      assert.equal(waitCalls, 0);
      assert.equal(getMessageCalls, 1);
    }
  }
});

test('a getMessage that never settles is aborted once the matcher deadline lapses, throwing did not finish within it under both forms', async () => {
  const msg = summary('m1', 'match');
  const inbox: InboxHandle = {
    id: 'in_1',
    recipient: unusedRecipient,
    async listMessagesPage() {
      return { messages: [msg], nextCursor: null };
    },
    async listMessages() {
      throw new Error('unused');
    },
    async getMessage(_messageId: string, options?: { signal?: AbortSignal }) {
      return new Promise<MessageDetail>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(
            new MailstestApiError(
              0,
              'request timed out in transport',
              'http://x',
            ),
          );
        });
      });
    },
    async getLinks() {
      throw new Error('unused');
    },
    async getCodes() {
      throw new Error('unused');
    },
    async getRaw() {
      throw new Error('unused');
    },
    async clear() {
      throw new Error('unused');
    },
    async deleteMessage() {
      throw new Error('unused');
    },
    async setPinned() {
      throw new Error('unused');
    },
    async waitForEmail() {
      throw new Error(
        'waitForEmail should not be called — the initial scan never finishes to reach it',
      );
    },
    redactSecrets: (text) => text,
  };

  for (const isNot of [false, true]) {
    const hungBody = receiveEmail(
      inbox,
      { subject: 'match', bodyContains: 'anything' },
      { timeout: 20, isNot },
    );
    assert.equal(
      await ending(hungBody),
      cut('the body read of message m1 got no answer', 20),
    );
  }
});

test('a match whose detail read only resolves after the deadline does not count: did not finish under both forms', async () => {
  let clock = 0;
  const now = () => clock;
  {
    const msg = summary('m1', 'match');
    let getMessageCalls = 0;
    const inbox: InboxHandle = {
      id: 'in_1',
      recipient: unusedRecipient,
      async listMessagesPage() {
        return { messages: [msg], nextCursor: null };
      },
      async listMessages() {
        throw new Error('unused');
      },
      async getMessage(messageId: string) {
        getMessageCalls += 1;
        // Burn past the deadline while "reading" the body — even though the
        // body goes on to match, evaluate() finishing after the deadline
        // must not win the walk.
        clock += 10_000;
        return { ...detail(messageId), text: 'match body' };
      },
      async getLinks() {
        throw new Error('unused');
      },
      async getCodes() {
        throw new Error('unused');
      },
      async getRaw() {
        throw new Error('unused');
      },
      async clear() {
        throw new Error('unused');
      },
      async deleteMessage() {
        throw new Error('unused');
      },
      async setPinned() {
        throw new Error('unused');
      },
      async waitForEmail() {
        throw new Error(
          'waitForEmail should not be called — the match arrived after the deadline, the walk must stop expired',
        );
      },
      redactSecrets: (text) => text,
    };

    for (const isNot of [false, true]) {
      clock = 0;
      getMessageCalls = 0;
      const lateMatch = receiveEmail(
        inbox,
        { subject: 'match', bodyContains: 'match body' },
        { timeout: 5_000, now, isNot },
      );
      assert.equal(
        await ending(lateMatch),
        cut('message m1 matched only after it'),
      );
      assert.equal(getMessageCalls, 1);
    }
  }
});

test('the reconcile loop (empty-inbox race backlog scan) honors the deadline mid-backlog, without a further wait call, throwing did not finish under both forms', async () => {
  let clock = 0;
  const now = () => clock;
  {
    const msg1 = summary('m1', 'match'); // oldest
    const msg2 = summary('m2', 'match');
    const msg3 = summary('m3', 'match'); // newest — what waitForEmail hands back, and what the reconcile walk reaches first
    let listCalls = 0;
    let waitCalls = 0;
    let getMessageCalls = 0;
    const inbox: InboxHandle = {
      id: 'in_1',
      recipient: unusedRecipient,
      async listMessagesPage() {
        listCalls += 1;
        if (listCalls === 1) return { messages: [], nextCursor: null }; // initial scan: empty
        return { messages: [msg3, msg2, msg1], nextCursor: null }; // reconcile scan: newest-first
      },
      async listMessages() {
        throw new Error('unused');
      },
      async getMessage(messageId: string) {
        getMessageCalls += 1;
        // Burn past the deadline while "reading" the newest candidate's
        // body — the next reconcile-loop iteration must see it and stop.
        clock += 10_000;
        return detail(messageId);
      },
      async getLinks() {
        throw new Error('unused');
      },
      async getCodes() {
        throw new Error('unused');
      },
      async getRaw() {
        throw new Error('unused');
      },
      async clear() {
        throw new Error('unused');
      },
      async deleteMessage() {
        throw new Error('unused');
      },
      async setPinned() {
        throw new Error('unused');
      },
      async waitForEmail() {
        waitCalls += 1;
        return { timedOut: false, message: msg3 };
      },
      redactSecrets: (text) => text,
    };

    for (const isNot of [false, true]) {
      clock = 0;
      listCalls = 0;
      waitCalls = 0;
      getMessageCalls = 0;
      const reconcileWalk = receiveEmail(
        inbox,
        { subject: 'match', bodyContains: 'never present' },
        { timeout: 5_000, now, isNot },
      );
      assert.equal(
        await ending(reconcileWalk),
        cut('the walk stopped with messages unchecked'),
      );
      assert.equal(getMessageCalls, 1);
      assert.equal(waitCalls, 1);
    }
  }
});

test('a candidate evicted from the ring mid-scan (404 on the detail fetch) is skipped, not a failure', async () => {
  const msg2 = summary('m2', 'match'); // newest — evaluated first, aged out before its detail fetch resolves
  const msg1 = summary('m1', 'match'); // older — still present, matches
  const inbox: InboxHandle = {
    id: 'in_1',
    recipient: unusedRecipient,
    async listMessagesPage() {
      return { messages: [msg2, msg1], nextCursor: null }; // newest-first
    },
    async listMessages() {
      throw new Error('unused');
    },
    async getMessage(messageId: string) {
      if (messageId === msg2.id) {
        throw new MailstestApiError(404, 'not found', 'http://x/m2');
      }
      return { ...detail(messageId), text: 'the match text' };
    },
    async getLinks() {
      throw new Error('unused');
    },
    async getCodes() {
      throw new Error('unused');
    },
    async getRaw() {
      throw new Error('unused');
    },
    async clear() {
      throw new Error('unused');
    },
    async deleteMessage() {
      throw new Error('unused');
    },
    async setPinned() {
      throw new Error('unused');
    },
    async waitForEmail() {
      throw new Error(
        'waitForEmail should not be called — a match is found in the initial scan',
      );
    },
    redactSecrets: (text) => text,
  };

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match', bodyContains: 'match text' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'm1');
});

/** A backlog of the given summaries whose details read `undecoded: true` for the ids listed, with no part otherwise unless `text` names one. */
function undecodedInbox(
  backlog: MessageSummary[],
  undecodedIds: string[],
  text: Record<string, string> = {},
): { inbox: InboxHandle; read: string[] } {
  const read: string[] = [];
  const inbox: InboxHandle = {
    ...fakeInbox({
      async listMessages() {
        return backlog;
      },
      async waitForEmail() {
        return { timedOut: true, message: null };
      },
    }),
    async getMessage(messageId: string) {
      read.push(messageId);
      const parts = {
        ...detail(messageId),
        text: text[messageId] ?? null,
        html: null,
      };
      return undecodedIds.includes(messageId)
        ? { ...parts, undecoded: true as const }
        : parts;
    },
  };
  return { inbox, read };
}

test('a body criterion that times out having met a candidate that was not decoded throws for it by name, while a decoded one with no part is a plain non-match', async () => {
  const { inbox, read } = undecodedInbox(
    [summary('m2', 'match'), summary('m1', 'match')], // m2 newest: decoded, no part
    ['m1'],
  );

  await assert.rejects(
    receiveEmail(
      inbox,
      { subject: 'match', bodyContains: 'anything' },
      { timeout: 5_000 },
    ),
    { name: 'Error', message: 'email not decoded, use raw (message m1)' },
  );
  assert.deepEqual(read, ['m2', 'm1']);
});

test('a check the deadline cuts after meeting a candidate that was not decoded throws did not finish, not email not decoded: a decoded match could have followed', async () => {
  let clock = 0;
  const { inbox } = undecodedInbox(
    [summary('m2', 'match'), summary('m1', 'match')], // m2 newest: not decoded
    ['m2'],
  );
  const read = inbox.getMessage;
  inbox.getMessage = async (id, options) => {
    clock = 10_000; // the read of m2 outlasts the deadline: m1 is never checked
    return read(id, options);
  };
  const cutAfterUndecoded = receiveEmail(
    inbox,
    { subject: 'match', bodyContains: 'anything' },
    { timeout: 5_000, now: () => clock },
  );
  assert.equal(
    await ending(cutAfterUndecoded),
    cut('the walk stopped with messages unchecked'),
    'did not finish outranks email not decoded',
  );
});

test('a body criterion skips a candidate that was not decoded and passes on a decoded match met after it', async () => {
  const { inbox, read } = undecodedInbox(
    [summary('m2', 'match'), summary('m1', 'match')], // m2 newest: not decoded
    ['m2'],
    { m1: 'the match text is here' },
  );

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match', bodyContains: 'match text' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass && outcome.message.id, 'm1');
  assert.deepEqual(read, ['m2', 'm1']);
});

test('negated, a body criterion throws at the first candidate that was not decoded, reading no further', async () => {
  const { inbox, read } = undecodedInbox(
    [summary('m2', 'match'), summary('m1', 'match')], // m2 newest: not decoded
    ['m2'],
    { m1: 'the match text is here' },
  );

  await assert.rejects(
    receiveEmail(
      inbox,
      { subject: 'match', bodyContains: 'absent text' },
      { timeout: 5_000, isNot: true },
    ),
    { name: 'Error', message: 'email not decoded, use raw (message m2)' },
  );
  assert.deepEqual(read, ['m2']);
});

test('subject and sender criteria read the summary alone: a message whose detail is undecoded matches them, its detail never read', async () => {
  let reads = 0;
  const inbox: InboxHandle = {
    ...fakeInbox({
      async listMessages() {
        return [summary('m1', 'match')];
      },
    }),
    async getMessage(messageId: string) {
      reads++;
      return { ...detail(messageId), undecoded: true as const };
    },
  };

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match', from: 'a@b.c' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass && outcome.message.id, 'm1');
  assert.equal(reads, 0);
});

test('a match on the first page of the backlog stops the walk without fetching a second page', async () => {
  const msg = summary('m1', 'match');
  let pageCalls = 0;
  const inbox: InboxHandle = {
    id: 'in_1',
    recipient: unusedRecipient,
    async listMessagesPage() {
      pageCalls += 1;
      return { messages: [msg], nextCursor: 'more' }; // a second page exists but must never be requested
    },
    async listMessages() {
      throw new Error('unused');
    },
    async getMessage() {
      throw new Error('unused — no bodyContains criterion');
    },
    async getLinks() {
      throw new Error('unused');
    },
    async getCodes() {
      throw new Error('unused');
    },
    async getRaw() {
      throw new Error('unused');
    },
    async clear() {
      throw new Error('unused');
    },
    async deleteMessage() {
      throw new Error('unused');
    },
    async setPinned() {
      throw new Error('unused');
    },
    async waitForEmail() {
      throw new Error(
        'waitForEmail should not be called — the first page already matches',
      );
    },
    redactSecrets: (text) => text,
  };

  const outcome = await receiveEmail(
    inbox,
    { subject: 'match' },
    { timeout: 5_000 },
  );

  assert.equal(outcome.pass, true);
  assert.equal(outcome.pass && outcome.message.id, 'm1');
  assert.equal(pageCalls, 1);
});

test('a deadline expiring mid-page-2 stops the backlog walk before a third page is ever requested, throwing did not finish under both forms', async () => {
  let clock = 0;
  const now = () => clock;
  {
    // None of the five pages' summaries match — the walk must exhaust the
    // deadline, not a match, to prove the page-3+ cutoff.
    const pages = [
      { messages: [summary('m5', 'nope')], nextCursor: 'p2' },
      { messages: [summary('m4', 'nope')], nextCursor: 'p3' },
      { messages: [summary('m3', 'nope')], nextCursor: 'p4' },
      { messages: [summary('m2', 'nope')], nextCursor: 'p5' },
      { messages: [summary('m1', 'nope')], nextCursor: null },
    ];
    let pageCalls = 0;
    let waitCalls = 0;
    const inbox: InboxHandle = {
      id: 'in_1',
      recipient: unusedRecipient,
      async listMessagesPage() {
        pageCalls += 1;
        // Burn past the 5s deadline while "fetching" the second page — the
        // walk must stop there, never requesting the third.
        if (pageCalls === 2) clock += 10_000;
        const page = pages[pageCalls - 1];
        if (!page) throw new Error('unexpected extra page request');
        return page;
      },
      async listMessages() {
        throw new Error('unused');
      },
      async getMessage() {
        throw new Error('unused — no bodyContains criterion');
      },
      async getLinks() {
        throw new Error('unused');
      },
      async getCodes() {
        throw new Error('unused');
      },
      async getRaw() {
        throw new Error('unused');
      },
      async clear() {
        throw new Error('unused');
      },
      async deleteMessage() {
        throw new Error('unused');
      },
      async setPinned() {
        throw new Error('unused');
      },
      async waitForEmail() {
        waitCalls += 1;
        throw new Error(
          'waitForEmail should not be called — the deadline was already exceeded during the backlog walk',
        );
      },
      redactSecrets: (text) => text,
    };

    for (const isNot of [false, true]) {
      clock = 0;
      pageCalls = 0;
      const pagedWalk = receiveEmail(
        inbox,
        { subject: 'match' },
        { timeout: 5_000, now, isNot },
      );
      assert.equal(
        await ending(pagedWalk),
        cut('the walk stopped with messages unchecked'),
      );
      assert.equal(pageCalls, 2, 'the third page must never be requested');
      assert.equal(waitCalls, 0);
    }
  }
});

/**
 * An inbox whose backlog is `backlog` and whose wait hands back `arrival`, the clock
 * set to `waitEndsAt` as it does; a body read sets it to `readEndsAt` when given.
 */
function clockedInbox(opts: {
  clock: { t: number };
  backlog: MessageSummary[];
  backlogEndsAt?: number;
  arrival?: MessageSummary;
  waitEndsAt?: number;
  readEndsAt?: number;
}): InboxHandle & { waits: number } {
  const inbox = fakeInbox({
    listMessages: async () => {
      if (opts.backlogEndsAt !== undefined) opts.clock.t = opts.backlogEndsAt;
      return opts.backlog;
    },
    waitForEmail: async () => {
      inbox.waits += 1;
      if (opts.arrival === undefined) throw new Error('no wait expected');
      if (opts.waitEndsAt !== undefined) opts.clock.t = opts.waitEndsAt;
      return { timedOut: false, message: opts.arrival };
    },
  }) as InboxHandle & { waits: number };
  inbox.waits = 0;
  inbox.getMessage = async (id: string) => {
    if (opts.readEndsAt !== undefined) opts.clock.t = opts.readEndsAt;
    return { ...detail(id), text: 'match body' };
  };
  return inbox;
}

test('a walk that ends exactly at the deadline still checks its last message, then throws no time was left to wait, never sending the wait, under both forms', async () => {
  for (const isNot of [false, true]) {
    const clock = { t: 0 };
    const inbox = clockedInbox({
      clock,
      backlog: [summary('m1', 'nope')],
      backlogEndsAt: 5_000,
    });
    const walkUsedAll = receiveEmail(
      inbox,
      { subject: 'match' },
      { timeout: 5_000, now: () => clock.t, isNot },
    );
    assert.equal(
      await ending(walkUsedAll),
      cut('no time was left to wait for new mail'),
    );
    assert.equal(inbox.waits, 0);
  }
});

test('a non-matching arrival that lands exactly at the deadline is checked, then throws no time was left to wait, never waiting again, under both forms', async () => {
  for (const isNot of [false, true]) {
    const clock = { t: 0 };
    const inbox = clockedInbox({
      clock,
      backlog: [summary('m1', 'nope')],
      arrival: summary('m2', 'nope'),
      waitEndsAt: 5_000,
    });
    const arrivalUsedAll = receiveEmail(
      inbox,
      { subject: 'match' },
      { timeout: 5_000, now: () => clock.t, isNot },
    );
    assert.equal(
      await ending(arrivalUsedAll),
      cut('no time was left to wait for new mail'),
    );
    assert.equal(inbox.waits, 1);
  }
});

test('an arrival the wait hands back past the deadline is never counted as checked: did not finish under both forms', async () => {
  for (const isNot of [false, true]) {
    const clock = { t: 0 };
    const inbox = clockedInbox({
      clock,
      backlog: [summary('m1', 'nope')],
      arrival: summary('m2', 'match'),
      waitEndsAt: 5_001,
    });
    const lateArrival = receiveEmail(
      inbox,
      { subject: 'match' },
      { timeout: 5_000, now: () => clock.t, isNot },
    );
    assert.equal(
      await ending(lateArrival),
      cut('the walk stopped with message m2 unchecked'),
    );
  }
});

test('an arrival whose body read resolves a match only past the deadline does not count: did not finish under both forms', async () => {
  for (const isNot of [false, true]) {
    const clock = { t: 0 };
    const inbox = clockedInbox({
      clock,
      backlog: [summary('m1', 'nope')],
      arrival: summary('m2', 'match'),
      waitEndsAt: 4_000,
      readEndsAt: 5_001,
    });
    const lateArrivalMatch = receiveEmail(
      inbox,
      { subject: 'match', bodyContains: 'match body' },
      { timeout: 5_000, now: () => clock.t, isNot },
    );
    assert.equal(
      await ending(lateArrivalMatch),
      cut('message m2 matched only after it'),
    );
  }
});

test('with to, the backlog walk and the wait read through inbox.recipient(to), never the unscoped reads', async () => {
  const seen: string[] = [];
  const scopedMsg = { ...summary('m1', 'match'), deliveredTo: ['me@x.y'] };
  let waits = 0;
  const base = fakeInbox({ listMessages: async () => [] });
  const inbox: InboxHandle = {
    ...base,
    async listMessagesPage() {
      throw new Error('unscoped list must not be called');
    },
    async waitForEmail() {
      throw new Error('unscoped wait must not be called');
    },
    recipient(address) {
      seen.push(address);
      return {
        inboxId: 'in_1',
        address,
        dashboardUrl: 'unused',
        async listMessagesPage() {
          return { messages: [], nextCursor: null };
        },
        async listMessages() {
          throw new Error('unused');
        },
        async waitForEmail() {
          waits += 1;
          return { timedOut: false, message: scopedMsg };
        },
        async clear() {
          throw new Error('unused');
        },
      };
    },
  };
  const outcome = await receiveEmail(
    inbox,
    { to: 'me@x.y', subject: 'match' },
    { timeout: 1000 },
  );
  assert.equal(outcome.pass, true);
  assert.equal(waits, 1);
  assert.deepEqual([...new Set(seen)], ['me@x.y']);
});

test('on the fixture handle, no to fails at once before any read, naming to', async () => {
  let reads = 0;
  const inbox = fakeInbox({
    listMessages: async () => {
      reads += 1;
      return [];
    },
  });
  markFixtureHandle(inbox);
  await assert.rejects(
    receiveEmail(inbox, { subject: 's' }, { timeout: 1000 }),
    (err: unknown) =>
      err instanceof MailstestScopeError && /`to`/.test(err.message),
  );
  assert.equal(reads, 0);
});

test('a timeout over the 15-minute cap rejects with the RangeError before any request', async () => {
  const boom = (): never => {
    throw new Error('no request may be made');
  };
  const inbox: InboxHandle = {
    id: 'in_1',
    recipient: unusedRecipient,
    listMessagesPage: boom,
    listMessages: boom,
    getMessage: boom,
    getLinks: boom,
    waitForEmail: boom,
    redactSecrets: (text: string) => text,
  } as unknown as InboxHandle;
  await assert.rejects(
    receiveEmail(inbox, { subject: 'x' }, { timeout: 900_001 }),
    (e: unknown) =>
      e instanceof RangeError &&
      e.message ===
        'toReceiveEmail: a timeout of 900001 ms is over the 15-minute cap (900000 ms)',
  );
});

test('a timeout of exactly 900000 ms is accepted by toReceiveEmail', async () => {
  const inbox = fakeInbox({
    async listMessages() {
      return [];
    },
    async waitForEmail() {
      return { timedOut: true, message: null };
    },
  });
  const outcome = await receiveEmail(
    inbox,
    { subject: 'x' },
    { timeout: 900_000 },
  );
  assert.equal(outcome.pass, false);
});
