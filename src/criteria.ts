import type { MessageDetail, MessageSummary } from './client.js';
import { assertDecoded } from './extract.js';

// Structural criteria only — exact value, regex, containment. Never fuzzy or
// model-assisted.
export interface ReceiveEmailCriteria {
  /** The envelope recipient the mail was delivered to — a plain string, matched case-insensitively by the server's scope. Reads go through `inbox.recipient(to)`, so it is never tested here. */
  to?: string;
  subject?: string | RegExp;
  from?: string | RegExp;
  bodyContains?: string;
}

// /g and /y regexes carry mutable lastIndex state across .test() calls —
// evaluating the same criterion twice must give the same verdict both times,
// so a stateful flag gets a fresh copy (lastIndex reset to 0) with the SAME
// flags instead of reusing it — dropping /y would silently turn a sticky
// anchor into an unanchored search.
function testStateless(re: RegExp, value: string): boolean {
  const stateless =
    re.global || re.sticky ? new RegExp(re.source, re.flags) : re;
  return stateless.test(value);
}

function matchesValue(
  value: string | null,
  criterion: string | RegExp | undefined,
): boolean {
  if (criterion === undefined) return true;
  if (value === null) return false;
  return typeof criterion === 'string'
    ? value === criterion
    : testStateless(criterion, value);
}

export function summaryMatches(
  summary: MessageSummary,
  criteria: ReceiveEmailCriteria,
): boolean {
  return (
    matchesValue(summary.subject, criteria.subject) &&
    matchesValue(summary.senderAddress, criteria.from)
  );
}

export function bodyMatches(
  detail: MessageDetail,
  criteria: ReceiveEmailCriteria,
): boolean {
  if (criteria.bodyContains === undefined) return true;
  assertDecoded(detail);
  const { bodyContains } = criteria;
  return (
    (detail.text ?? '').includes(bodyContains) ||
    (detail.html ?? '').includes(bodyContains)
  );
}

// Values only — the criteria object structurally can never carry the API
// key, so this stays a plain, honest dump (the key is kept out by
// construction, not by omission here).
export function describeCriteria(criteria: ReceiveEmailCriteria): string {
  const parts: string[] = [];
  if (criteria.to !== undefined) parts.push(`to ${criteria.to}`);
  if (criteria.subject !== undefined)
    parts.push(`subject ${String(criteria.subject)}`);
  if (criteria.from !== undefined) parts.push(`from ${String(criteria.from)}`);
  if (criteria.bodyContains !== undefined) {
    parts.push(`bodyContains "${criteria.bodyContains}"`);
  }
  return parts.join(', ');
}
