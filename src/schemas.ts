import { z } from 'zod';

/** The limits an inbox's plan sets: the ring it keeps, the days a message lives, the inboxes the workspace may hold and the largest message it accepts. */
const inboxLimits = z.object({
  ring: z.number().int(),
  retentionDays: z.number().int(),
  inboxes: z.number().int(),
  maxMessageBytes: z.number().int(),
});

/** An inbox's identity; no password lives here. */
const inboxSummary = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string(),
});

/** One row of the inbox list: the identity, the mail it holds, whether capture is frozen, and its limits. */
const inboxListItem = inboxSummary.extend({
  emailCount: z.number().int(),
  lastEmailAt: z.string().nullable(),
  frozen: z.boolean(),
  limits: inboxLimits,
});

/** The workspace's inboxes, with the plan's limits on their own for a workspace that has none. */
export const listInboxesResponse = z.object({
  inboxes: z.array(inboxListItem),
  limits: inboxLimits,
});

/** When the inbox stops; null for a durable inbox. */
const inboxStopsAt = z.string().datetime().nullable();

/** An inbox's SMTP credential as a create answers it: the password once, or null on a replay of the same idempotency key. */
export const credentialRevealResponse = z.discriminatedUnion('replayed', [
  inboxSummary.extend({
    password: z.string(),
    replayed: z.literal(false),
    expiresAt: inboxStopsAt,
  }),
  inboxSummary.extend({
    password: z.null(),
    replayed: z.literal(true),
    expiresAt: inboxStopsAt,
  }),
]);

/** An inbox delete's receipt. */
export const deleteInboxResponse = z.object({ deleted: z.literal(true) });

/** A clear's receipt: how many messages it removed. */
export const clearMessagesResponse = z.object({
  cleared: z.literal(true),
  count: z.number().int().nonnegative(),
});

/** A message delete's receipt. */
export const deleteMessageResponse = deleteInboxResponse;

/** A pin or unpin's answer: the message and its resulting state. */
export const setPinnedResponse = z.object({
  id: z.string(),
  pinned: z.boolean(),
});

/** Present, and `true`, only when no decode read the message: capture kept its raw bytes alone, so its sender and subject are unknown, not absent. */
const rawOnly = z.literal(true).optional();

/** One captured message as a list row; `deliveredTo` holds the envelope recipients, a Bcc'd address included. */
export const messageSummary = z.object({
  id: z.string(),
  senderName: z.string().nullable(),
  senderAddress: z.string().nullable(),
  subject: z.string().nullable(),
  sizeBytes: z.number().int(),
  parseFailed: z.boolean(),
  rawOnly,
  createdAt: z.string(),
  expiresAt: z.string(),
  pinned: z.boolean(),
  deliveredTo: z.array(z.string()),
});

/** One page of an inbox's messages, newest first; `nextCursor` is null once none remains. */
export const listMessagesResponse = z.object({
  messages: z.array(messageSummary),
  nextCursor: z.string().nullable(),
});

/** One header as received. */
const messageHeader = z.object({
  name: z.string(),
  value: z.string(),
});

/** One attachment's manifest entry, never its bytes. */
const messageAttachment = z.object({
  index: z.number().int(),
  filename: z.string().nullable(),
  contentType: z.string(),
  disposition: z.enum(['inline', 'attachment']),
  sizeBytes: z.number().int(),
  cid: z.string().nullable(),
});

/** One message decoded once at capture: its parts, headers and attachment manifest. */
export const messageDetailResponse = z.object({
  id: z.string(),
  senderName: z.string().nullable(),
  senderAddress: z.string().nullable(),
  subject: z.string().nullable(),
  recipients: z.object({
    to: z.array(z.string()),
    cc: z.array(z.string()),
  }),
  deliveredTo: z.array(z.string()),
  date: z.string().nullable(),
  messageId: z.string().nullable(),
  sizeBytes: z.number().int(),
  parseFailed: z.boolean(),
  rawOnly,
  /** Present, and `true`, only when the message was not decoded: its headers, attachments, text, HTML, date and Message-ID are not listed, so the empty values say nothing about it. */
  undecoded: z.literal(true).optional(),
  expiresAt: z.string(),
  pinned: z.boolean(),
  text: z.string().nullable(),
  html: z.string().nullable(),
  headers: z.array(messageHeader),
  attachments: z.array(messageAttachment),
});

/** A wait's outcome: the message that arrived, or the structured timeout; never both, never neither. */
export const waitForEmailResponse = z
  .object({
    timedOut: z.boolean(),
    message: messageSummary.nullable(),
    evicted: z.number().int().min(0).max(1000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.timedOut === (value.message !== null)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'exactly one outcome: an arrived message (timedOut=false) or a timeout (timedOut=true, message=null)',
      });
    }
    if (value.evicted !== undefined && value.message !== null) {
      ctx.addIssue({
        code: 'custom',
        message: '`evicted` only on a timeout, never beside a message',
      });
    }
  });

/** What every key reveal names; never key material. */
const apiKeyIdentity = {
  id: z.string(),
  name: z.string(),
  fragment: z.string(),
  expiresAt: z.string().nullable(),
};

/** A run key as a mint answers it: the key once, or null on a replay of the same idempotency key. */
export const apiKeyRevealResponse = z.discriminatedUnion('replayed', [
  z.object({
    ...apiKeyIdentity,
    key: z.string(),
    replayed: z.literal(false),
  }),
  z.object({
    ...apiKeyIdentity,
    key: z.null(),
    replayed: z.literal(true),
  }),
]);

/** A run key revoke's receipt. */
export const revokeApiKeyResponse = z.object({ revoked: z.literal(true) });
