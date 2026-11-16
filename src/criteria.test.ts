import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeCriteria, summaryMatches } from './criteria.js';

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

test('exact-string subject matches only the exact value', () => {
  assert.equal(summaryMatches(summary, { subject: 's' }), true);
  assert.equal(summaryMatches(summary, { subject: 'other' }), false);
});

test('a RegExp subject criterion tests against the subject', () => {
  assert.equal(summaryMatches(summary, { subject: /^s$/ }), true);
  assert.equal(summaryMatches(summary, { subject: /^nope$/ }), false);
});

test('from matches senderAddress, not senderName', () => {
  assert.equal(summaryMatches(summary, { from: 'a@b.c' }), true);
  assert.equal(summaryMatches(summary, { from: 'wrong@b.c' }), false);
});

test('a null subject never matches a string criterion', () => {
  const nullSubject = { ...summary, subject: null };
  assert.equal(summaryMatches(nullSubject, { subject: 's' }), false);
  assert.equal(summaryMatches(nullSubject, { subject: /.*/ }), false);
});

test('the same summary and criteria produce the same verdict every time', () => {
  const criteria = { subject: 's', from: 'a@b.c' };
  assert.equal(
    summaryMatches(summary, criteria),
    summaryMatches(summary, criteria),
  );
  assert.equal(summaryMatches(summary, criteria), true);
});

test('a global RegExp criterion stays stateless across repeated evaluations', () => {
  const criteria = { subject: /^s$/g };
  assert.equal(summaryMatches(summary, criteria), true);
  assert.equal(summaryMatches(summary, criteria), true);
});

test('a sticky RegExp criterion preserves anchoring — it never degrades into an unanchored search', () => {
  const midString = { ...summary, subject: 'prefix reset' };
  const criteria = { subject: /reset/y };
  assert.equal(summaryMatches(midString, criteria), false);
  assert.equal(summaryMatches(midString, criteria), false);
});

test('a sticky RegExp criterion anchored at the start stays true across repeated evaluations', () => {
  const anchored = { ...summary, subject: 'Order confirmed' };
  const criteria = { subject: /^Order/y };
  assert.equal(summaryMatches(anchored, criteria), true);
  assert.equal(summaryMatches(anchored, criteria), true);
});

test('describeCriteria prints to first, then the other criteria', () => {
  assert.equal(
    describeCriteria({ to: 'a@b.c', subject: 'x', bodyContains: 'y' }),
    'to a@b.c, subject x, bodyContains "y"',
  );
  assert.equal(describeCriteria({ subject: /s/ }), 'subject /s/');
});
