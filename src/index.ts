import { expect as baseExpect } from '@playwright/test';
import type { InboxHandle } from './client.js';
import { describeCriteria } from './criteria.js';
import type { ReceiveEmailCriteria } from './matcher.js';
import { describeWaitEnd, receiveEmail } from './matcher.js';

export * from './client.js';
export {
  extractCodes,
  extractLinks,
  type MessageCode,
  type MessageLink,
  type MessageParts,
} from './extract.js';
export type { ReceiveEmailCriteria };

export const expect = baseExpect.extend({
  async toReceiveEmail(
    inbox: InboxHandle,
    criteria: ReceiveEmailCriteria,
    options?: { timeout?: number },
  ) {
    const outcome = await receiveEmail(inbox, criteria, {
      timeout: options?.timeout ?? 30_000,
      isNot: this.isNot,
    });
    return outcome.pass
      ? {
          pass: true,
          message: () =>
            inbox.redactSecrets(
              `expected inbox ${inbox.id} not to receive a matching email, but "${outcome.message.subject}" matched`,
            ),
        }
      : {
          pass: false,
          message: () =>
            inbox.redactSecrets(
              `expected inbox ${inbox.id} to receive an email matching ${describeCriteria(criteria)} within the timeout;` +
                ` ${describeWaitEnd(outcome.wait, criteria.to, outcome.since)};` +
                ` observed instead: ${outcome.observed.length === 0 ? 'no mail' : outcome.observed.map((m) => `"${m.subject}" from ${m.senderAddress}`).join(', ')}` +
                (criteria.to === undefined
                  ? ''
                  : `; the same mail in the dashboard: ${inbox.recipient(criteria.to).dashboardUrl}`),
            ),
        };
  },
});
