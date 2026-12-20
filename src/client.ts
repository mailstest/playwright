import type { z } from 'zod';
import {
  assertDecoded,
  extractCodes,
  extractLinks,
  type MessageCode,
  type MessageLink,
} from './extract.js';
import * as schemas from './schemas.js';
import { isFixtureHandle } from './scope.js';
import { chainWait } from './wait.js';

export type InboxSummary = z.infer<
  typeof schemas.listInboxesResponse
>['inboxes'][number];
export type MessageSummary = z.infer<typeof schemas.messageSummary>;
export type MessageDetail = z.infer<typeof schemas.messageDetailResponse>;
export type MessageLinks = { links: MessageLink[] };
export type MessageCodes = { codes: MessageCode[] };
/**
 * The wait's outcome: the message, or a timeout. A timed-out wait on an
 * address carries `evicted` exactly as the API's last answer gave it — how
 * many messages to that address the inbox's limits evicted in the last 24
 * hours after `since` (1000 means 1000 or more) — and none when that answer
 * had none. The SDK never computes it.
 */
export type WaitResult = z.infer<typeof schemas.waitForEmailResponse>;
/**
 * What a create answers: the new inbox's identity plus its SMTP credential —
 * or, for a create repeated under the same idempotency key, that identity
 * with the password null in its place.
 * Named for the credential, not the inbox, because `InboxSummary` above is
 * already the LIST row — and because this is the one shape in the SDK that
 * carries a password.
 */
export type InboxCredentials = z.infer<typeof schemas.credentialRevealResponse>;
/** A create that MADE an inbox — the union's issuance member, so the password is present by the contract's own construction rather than by an intersection bolted on. */
export type InboxIssuance = Extract<InboxCredentials, { replayed: false }>;
/**
 * What a mint answers: the key's identity, its non-secret fragment, the key
 * itself — its single exposure — and the moment it stops (null only for a key
 * the dashboard issued, never for one minted here). A mint repeated under the
 * same idempotency key answers the same identity with the key null.
 */
export type ApiKeyReveal = z.infer<typeof schemas.apiKeyRevealResponse>;
/** A mint that MINTED a key — the union's issuance member, for the reason `InboxIssuance` is. */
export type ApiKeyIssuance = Extract<ApiKeyReveal, { replayed: false }>;

// Bumped together with package.json's version; a unit test holds the two equal.
const SDK_VERSION = '0.3.0';
// Names the client family and version in every request; it carries no secret.
const USER_AGENT = `mailstest-playwright/${SDK_VERSION} node/${process.versions.node.split('.')[0]}`;

export interface MailstestClientOptions {
  /** Origin of the mailstest deployment, e.g. https://app.example.com — the client adds /v1. */
  baseUrl: string;
  /** Workspace API key (mtst_api_…). The ONLY credential the SDK accepts. */
  apiKey: string;
  /** Custom fetch implementation (tests, instrumented transports); defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

// Guards the empty-secret case: splitting on '' would insert '[redacted]'
// between every character instead of doing nothing.
export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[redacted]');
}

/** An API error code: lowercase letters, digits and hyphens, as the API's `{"error":"<code>"}` bodies write them. */
const ERROR_CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** The `error` code of an answer's (already scrubbed) JSON body, or undefined when it has none of that form. */
function errorCodeOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const code = (parsed as { error?: unknown }).error;
    return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

// The message deliberately carries status, the API's error code + URL only —
// never headers, never the key. status 0 means a transport-level failure
// (never a real HTTP response) — abort/timeout or a redacted rethrow of
// whatever the fetch implementation threw.
export class MailstestApiError extends Error {
  readonly status: number;
  /** The API's error code from the answer's body (`rate-limited`, `too-many-waits`, `wait-budget-exhausted`, `not-found`, …); undefined when the answer carries none, status 0 included. */
  readonly code: string | undefined;
  readonly body: string;
  /** The request's URL, already redacted of this client's own key — kept so a caller holding a second secret can rebuild a fully redacted copy. */
  readonly url: string;
  /** The answer's `Retry-After` in milliseconds, when it is a whole number of seconds; an HTTP-date or anything else is undefined. */
  readonly retryAfterMs: number | undefined;
  constructor(
    status: number,
    body: string,
    url: string,
    retryAfterMs?: number,
    /** Only ever another MailstestApiError, already scrubbed: the paced 429 whose pause the caller's signal ended. */
    cause?: MailstestApiError,
  ) {
    const code = status === 0 ? undefined : errorCodeOf(body);
    super(
      `mailstest API request failed with ${status}${code === undefined ? '' : ` ${code}`} for ${url}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'MailstestApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.url = url;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMsOf(res: Response): number | undefined {
  const v = res.headers?.get?.('retry-after')?.trim();
  return v !== undefined && /^\d{1,6}$/.test(v) ? Number(v) * 1000 : undefined;
}

/**
 * A refusal that only asks for time: 429 `rate-limited` (the key's or the
 * workspace's request rate) or `too-many-waits` (the inbox holds its parked
 * waits). Every verb reads or repeats safely, so the same call sent again
 * after `Retry-After` is the answer. `wait-budget-exhausted` is not one: the
 * inbox's hour of waiting is spent, and a retry would hide it.
 */
export function isPacedRefusal(err: unknown): err is MailstestApiError {
  if (!(err instanceof MailstestApiError) || err.status !== 429) return false;
  return err.code === 'rate-limited' || err.code === 'too-many-waits';
}

/** The longest an ordinary verb waits out one 429 before its one retry. */
const MAX_REFUSAL_PAUSE_MS = 60_000;

/**
 * Raised when a read scoped to one address meets a message that was not
 * delivered to it, and when the run fixture's inbox is asked for mail it does
 * not scope. The server filters by `to`; this is the client refusing to trust
 * the filter alone, so a server that ignored `to` (an older build) cannot hand
 * a test another test's mail. It names the address, never a secret.
 */
export class MailstestScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailstestScopeError';
  }
}

/** The server scope's fold, copied so the package carries no server code: each code point's Unicode simple lowercase mapping, one code point to one (Σ to σ wherever it stands, İ to i). */
const fold = (s: string): string =>
  s.replaceAll('\u0130', 'i').replaceAll('\u03a3', '\u03c3').toLowerCase();

function assertDeliveredTo(to: string, messages: MessageSummary[]): void {
  const want = fold(to);
  for (const m of messages) {
    if (!m.deliveredTo.some((a) => fold(a) === want)) {
      throw new MailstestScopeError(
        `mailstest: a read scoped to to=${to} returned message ${m.id}, which was not delivered to ${to}`,
      );
    }
  }
}

export function buildV1Url(
  baseUrl: string,
  segments: string[],
  query?: Record<string, string>,
): string {
  const path = segments.map(encodeURIComponent).join('/');
  const qs =
    query && Object.keys(query).length > 0
      ? `?${new URLSearchParams(query)}`
      : '';
  return `${baseUrl.replace(/\/$/, '')}/v1/${path}${qs}`;
}

interface RawResponse {
  bytes: Uint8Array;
  filename: string | null;
}

// RFC 6266: prefer the RFC 5987 `filename*=UTF-8''<percent-encoded>` extended
// param (the real, possibly non-ASCII name) over the plain `filename="..."`
// fallback, which the server emits as a SANITIZED ASCII value — not
// percent-encoded, so it must never be run through decodeURIComponent (a
// sender-controlled bare `%` would throw).
export function parseFilename(header: string | null): string | null {
  if (!header) return null;
  const ext = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (ext?.[1]) {
    try {
      return decodeURIComponent(ext[1]);
    } catch {
      // malformed extended param — fall back to the plain value
    }
  }
  return /filename="([^"]*)"/.exec(header)?.[1] ?? null;
}

/** One address's view of an inbox: every request carries `to=<address>`, and every message returned is checked to have been delivered to it. */
export interface RecipientHandle {
  readonly inboxId: string;
  readonly address: string;
  /** The dashboard's view of the inbox filtered to this address. */
  readonly dashboardUrl: string;
  listMessagesPage(options?: {
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{ messages: MessageSummary[]; nextCursor: string | null }>;
  listMessages(options?: { signal?: AbortSignal }): Promise<MessageSummary[]>;
  waitForEmail(options?: {
    timeout?: number;
    since?: string;
  }): Promise<WaitResult>;
  /** Removes this address's mail only, pinned included; a zero count is a success. */
  clear(options?: {
    signal?: AbortSignal;
  }): Promise<{ cleared: true; count: number }>;
}

export interface InboxHandle {
  readonly id: string;
  /** Reads, waits and clears scoped to one envelope recipient. */
  recipient(address: string): RecipientHandle;
  /** One raw /v1 page of the backlog, newest-first; nextCursor is null once none remains. */
  listMessagesPage(options?: {
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{ messages: MessageSummary[]; nextCursor: string | null }>;
  /** The whole backlog, newest-first — every /v1 page is followed by its nextCursor internally until none remains. */
  listMessages(options?: { signal?: AbortSignal }): Promise<MessageSummary[]>;
  getMessage(
    messageId: string,
    options?: { signal?: AbortSignal },
  ): Promise<MessageDetail>;
  /** The links of one message as it wrote them, computed here from `getMessage`: HTML anchors in document order, then the text part's URLs; nothing is fetched or judged. */
  getLinks(
    messageId: string,
    options?: { signal?: AbortSignal },
  ): Promise<MessageLinks>;
  /**
   * The codes the caller's own pattern (a string or a `RegExp`, matched
   * globally with JavaScript's engine) finds in one message's subject, text
   * and visible HTML, computed here from `getMessage`. A value is the first
   * capturing group when it took part, else the whole match.
   */
  getCodes(
    messageId: string,
    pattern: string | RegExp,
    options?: { signal?: AbortSignal },
  ): Promise<MessageCodes>;
  getRaw(messageId: string): Promise<RawResponse>;
  clear(): Promise<{ cleared: true; count: number }>;
  /** Deletes one message on demand, pinned or not; a foreign or already-gone id rejects with a 404 MailstestApiError. */
  deleteMessage(messageId: string): Promise<void>;
  /** Pins or unpins one message, idempotently; pinning past the inbox's cap rejects with a 409 MailstestApiError whose body names the cap. */
  setPinned(
    messageId: string,
    pinned: boolean,
  ): Promise<{ id: string; pinned: boolean }>;
  waitForEmail(options?: {
    timeout?: number;
    since?: string;
  }): Promise<WaitResult>;
  /** Scrubs this client's configured secrets from arbitrary text — used by the matcher's diagnostics. */
  redactSecrets(text: string): string;
}

export interface MailstestClient {
  listInboxes(): Promise<InboxSummary[]>;
  /**
   * Provisions an inbox on the key's workspace and returns its identity with
   * its SMTP credential. The password is returned HERE and nowhere else,
   * ever — the SDK neither keeps it nor sends it anywhere afterwards, so
   * store it or lose it. A workspace already holding as many inboxes as its
   * plan covers rejects with a 409 MailstestApiError whose body names the cap.
   *
   * `expiresIn` declares how long the inbox may live, in seconds; `maxUses`
   * how many authentications its credential covers (an SMTP AUTH, or a
   * door request that captures), and it requires `expiresIn`. A lifetime
   * declared with no budget derives ONE — one authentication, not one
   * message. Omit both for a durable inbox. Bounds are the platform's: a
   * value outside them rejects with a 400 MailstestApiError.
   *
   * Two shapes, one call. WITHOUT an idempotency key a create can only ever
   * be an issuance — the platform has nothing to replay — so the answer is
   * typed as one and `password` is a string. WITH a key, repeating the
   * identical create answers the inbox the first attempt made: `replayed`
   * true and `password` null, since the password was that attempt's single
   * exposure. The overloads say exactly that, so a caller that never asks
   * for idempotency never has to narrow.
   */
  createInbox(options: {
    name: string;
    expiresIn?: number;
    maxUses?: number;
    idempotencyKey?: undefined;
    signal?: AbortSignal;
  }): Promise<InboxIssuance>;
  createInbox(options: {
    name: string;
    expiresIn?: number;
    maxUses?: number;
    idempotencyKey: string;
    signal?: AbortSignal;
  }): Promise<InboxCredentials>;
  /**
   * The widest form, for wrapper and configuration code forwarding a value
   * typed `string | undefined` — which matches NEITHER narrow overload and
   * would otherwise force a cast or a branch. Last, so a known
   * key and a known absence still pick the narrower answers above.
   */
  createInbox(options: {
    name: string;
    expiresIn?: number;
    maxUses?: number;
    idempotencyKey?: string;
    signal?: AbortSignal;
  }): Promise<InboxCredentials>;
  /**
   * Deletes an inbox with its credential, its captured mail and the bytes
   * behind it. `confirmName` must equal the inbox's name exactly — no trim,
   * no case fold — or it rejects with 400; a foreign or already-gone id
   * rejects with 404.
   */
  deleteInbox(
    inboxId: string,
    options: { confirmName: string; signal?: AbortSignal },
  ): Promise<void>;
  /**
   * Mints a run key on the key's workspace, living `expiresIn` seconds. Only a
   * DURABLE key mints: a run key whose request would mint rejects with a 403
   * MailstestApiError. The answer is the key's single exposure — the SDK
   * neither keeps it nor sends it anywhere afterwards.
   *
   * The create's two shapes, on the mint: without an idempotency key the
   * answer is an issuance and `key` is a string; with one, a repeat answers
   * the key the first attempt minted, `replayed` true and `key` null. A
   * repeat mints nothing, so it is answered to any key of the workspace — a
   * run key included — before the durable-key rule, as are the 409s a spent,
   * in-flight or gone idempotency key draws.
   */
  mintRunKey(options: {
    name: string;
    expiresIn: number;
    idempotencyKey?: undefined;
    signal?: AbortSignal;
  }): Promise<ApiKeyIssuance>;
  mintRunKey(options: {
    name: string;
    expiresIn: number;
    idempotencyKey: string;
    signal?: AbortSignal;
  }): Promise<ApiKeyReveal>;
  /** The widest form, for the reason `createInbox`'s third overload gives. */
  mintRunKey(options: {
    name: string;
    expiresIn: number;
    idempotencyKey?: string;
    signal?: AbortSignal;
  }): Promise<ApiKeyReveal>;
  /**
   * Revokes a run key of the caller's workspace — its own, so a run cleans up
   * after itself, or another run's. A durable key, a foreign key and an id
   * that never existed all reject with a 404 MailstestApiError.
   */
  revokeRunKey(
    keyId: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ revoked: true }>;
  inbox(inboxId: string): InboxHandle;
  /**
   * Scrub `secret` from everything this client says from now on — bodies,
   * URLs and transport failures alike. A secret this client ITSELF issued is
   * registered without being asked: a create's password and a mint's key are
   * protected the moment they are parsed. This is for the other case — a
   * secret the client never issued, such as the durable key a run fixture
   * mints with and then reads the workspace under a different one.
   */
  protectSecret(secret: string): void;
}

export function createClient(options: MailstestClientOptions): MailstestClient {
  const { baseUrl, apiKey, fetchImpl = fetch } = options;
  // The key is always scrubbed; a caller holding further secrets — the run
  // fixture, which learns an SMTP password with every inbox it makes — adds
  // them through `protectSecret`. Redaction stays at THIS boundary rather
  // than in a facade around the client: every verb, and every verb added
  // later, passes through `request`/`readBody`, so nothing can escape it by
  // being forgotten.
  const secrets = [apiKey];
  const protect = (secret: string): void => {
    if (secret && !secrets.includes(secret)) secrets.push(secret);
  };
  const scrub = (text: string): string =>
    secrets.reduce((acc, secret) => redactSecret(acc, secret), text);

  // abortAfterMs is only ever passed for the /wait request — it gets an
  // internal timer and no caller signal, and its parsed JSON body back.
  // Ordinary requests may carry a JSON body (the pin PATCH, the provisioning
  // create and delete) or a bare caller
  // signal with no timer of its own (a backlog page, cancelled by the
  // matcher's own deadline) — never both, so one positional slot serves
  // json and abortAfterMs, told apart by type, with the signal always last.
  function attempt(
    segments: string[],
    method?: string,
    query?: Record<string, string>,
    json?: object,
    signal?: AbortSignal,
  ): Promise<Response>;
  function attempt(
    segments: string[],
    method: string,
    query: Record<string, string> | undefined,
    abortAfterMs: number,
  ): Promise<unknown>;
  async function attempt(
    segments: string[],
    method = 'GET',
    query?: Record<string, string>,
    jsonOrAbortAfterMs?: object | number,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    const abortAfterMs =
      typeof jsonOrAbortAfterMs === 'number' ? jsonOrAbortAfterMs : undefined;
    const json =
      typeof jsonOrAbortAfterMs === 'object' ? jsonOrAbortAfterMs : undefined;
    const url = buildV1Url(baseUrl, segments, query);
    const controller =
      abortAfterMs === undefined ? undefined : new AbortController();
    const timer =
      controller === undefined
        ? undefined
        : setTimeout(() => controller.abort(), abortAfterMs);
    const signal = controller?.signal ?? callerSignal;
    try {
      const res = await fetchImpl(url, {
        method,
        headers:
          json === undefined
            ? { authorization: `Bearer ${apiKey}`, 'user-agent': USER_AGENT }
            : {
                authorization: `Bearer ${apiKey}`,
                'content-type': 'application/json',
                'user-agent': USER_AGENT,
              },
        body: json === undefined ? undefined : JSON.stringify(json),
        signal,
      });
      if (controller !== undefined) {
        // Wait requests: consume the body INSIDE the armed abort window —
        // headers resolving is not enough, a stalled body stream must hit
        // the same abort as a stalled header response.
        const text = await res.text();
        if (!res.ok) {
          throw new MailstestApiError(
            res.status,
            scrub(text),
            scrub(url),
            retryAfterMsOf(res),
          );
        }
        try {
          return JSON.parse(text);
        } catch (err) {
          // A whole answer that is not JSON keeps its own status, so the wait
          // never takes it for a cut; JSON.parse's SyntaxError quotes the body.
          throw new MailstestApiError(
            res.status,
            scrub(String(err)),
            scrub(url),
          );
        }
      }
      if (!res.ok) {
        throw new MailstestApiError(
          res.status,
          scrub(await res.text()),
          scrub(url),
          retryAfterMsOf(res),
        );
      }
      return res;
    } catch (err) {
      // The !res.ok branch above already threw a MailstestApiError inside
      // this try — that one carries the real HTTP status and must pass
      // through untouched (e.g. the revoked-key e2e asserts on it).
      if (err instanceof MailstestApiError) throw err;
      if (controller?.signal.aborted) {
        throw new MailstestApiError(
          0,
          'wait request timed out in transport',
          scrub(url),
        );
      }
      // Anything else is a raw transport failure — an injected fetchImpl's
      // thrown error could embed request headers, so redact before it
      // propagates. No `cause`: attaching the original error would re-carry
      // (and re-leak) whatever it embedded.
      throw new MailstestApiError(0, scrub(String(err)), scrub(url));
    } finally {
      clearTimeout(timer);
    }
  }

  // An ordinary verb that meets a paced 429 sends the same call once more
  // after `Retry-After` (at most MAX_REFUSAL_PAUSE_MS), inside its caller's
  // signal. A wait (`abortAfterMs`) is left to `chainWait`, which paces its
  // legs inside its own deadline.
  const request = (async (...a: Parameters<typeof attempt>) => {
    const args = a as unknown as [
      string[],
      string?,
      Record<string, string>?,
      (object | number)?,
      AbortSignal?,
    ];
    try {
      return await (attempt as (...x: typeof args) => Promise<unknown>)(
        ...args,
      );
    } catch (err) {
      if (typeof args[3] === 'number' || !isPacedRefusal(err)) throw err;
      const signal = args[4];
      await new Promise<void>((resolve, reject) => {
        const fail = () =>
          reject(
            new MailstestApiError(
              0,
              scrub(String(signal?.reason)),
              scrub(buildV1Url(baseUrl, args[0], args[2])),
              undefined,
              err,
            ),
          );
        if (signal?.aborted) return fail();
        const timer = setTimeout(
          () => {
            signal?.removeEventListener('abort', fail);
            resolve();
          },
          Math.min(err.retryAfterMs ?? 1_000, MAX_REFUSAL_PAUSE_MS),
        );
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            fail();
          },
          { once: true },
        );
      });
      return (attempt as (...x: typeof args) => Promise<unknown>)(...args);
    }
  }) as typeof attempt;

  // Guards every ordinary body read (json/arrayBuffer) the same way request()
  // already guards the wait path's text() read: a fetchImpl whose response
  // stream rejects can throw an error embedding request headers, so it must
  // be caught and redacted here too, not just at the fetch call itself.
  async function readBody<T>(url: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof MailstestApiError) throw err;
      throw new MailstestApiError(0, scrub(String(err)), scrub(url));
    }
  }

  async function requestRaw(segments: string[]): Promise<RawResponse> {
    const res = await request(segments);
    const bytes = await readBody(buildV1Url(baseUrl, segments), () =>
      res.arrayBuffer(),
    );
    return {
      bytes: new Uint8Array(bytes),
      filename: parseFilename(res.headers.get('content-disposition')),
    };
  }

  function makeInboxHandle(inboxId: string): InboxHandle {
    const messagesSegments = ['inboxes', inboxId, 'messages'];
    async function getMessage(
      messageId: string,
      options: { signal?: AbortSignal } = {},
    ) {
      const segments = [...messagesSegments, messageId];
      const res = await request(
        segments,
        'GET',
        undefined,
        undefined,
        options.signal,
      );
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      return schemas.messageDetailResponse.parse(body);
    }

    // `to` undefined is the whole inbox; defined, every request names it and
    // every message that comes back is checked against it.
    async function page(
      to: string | undefined,
      options: { cursor?: string; signal?: AbortSignal } = {},
    ) {
      const query: Record<string, string> = {};
      if (to !== undefined) query.to = to;
      if (options.cursor !== undefined) query.cursor = options.cursor;
      const res = await request(
        messagesSegments,
        'GET',
        query,
        undefined,
        options.signal,
      );
      const body = await readBody(buildV1Url(baseUrl, messagesSegments), () =>
        res.json(),
      );
      const parsed = schemas.listMessagesResponse.parse(body);
      if (to !== undefined) assertDeliveredTo(to, parsed.messages);
      return parsed;
    }

    async function all(to: string | undefined, signal?: AbortSignal) {
      const out: MessageSummary[] = [];
      let cursor: string | undefined;
      for (;;) {
        const p = await page(to, { cursor, signal });
        out.push(...p.messages);
        if (p.nextCursor === null) return out;
        cursor = p.nextCursor;
      }
    }

    function wait(
      to: string | undefined,
      { timeout = 30_000, since }: { timeout?: number; since?: string } = {},
    ) {
      return chainWait(
        async ({ timeoutSeconds, since: cursor }) => {
          const query: Record<string, string> = {
            timeoutSeconds: String(timeoutSeconds),
          };
          if (to !== undefined) query.to = to;
          // `''` is a value the wait contract accepts (a garbage cursor the
          // server walks deterministically) — only undefined means "no cursor".
          if (cursor !== undefined) query.since = cursor;
          const segments = [...messagesSegments, 'wait'];
          // Server holds the request open up to timeoutSeconds; +10s is
          // network grace before the client gives up on transport.
          const body = await request(
            segments,
            'GET',
            query,
            timeoutSeconds * 1000 + 10_000,
          );
          const parsed = schemas.waitForEmailResponse.parse(body);
          if (to !== undefined && parsed.message !== null) {
            assertDeliveredTo(to, [parsed.message]);
          }
          return parsed;
        },
        { timeoutMs: timeout, since },
      );
    }

    async function clearMessages(to: string | undefined, signal?: AbortSignal) {
      // The server refuses a clear that names nothing: `all=true` says it.
      const res = await request(
        messagesSegments,
        'DELETE',
        to === undefined ? { all: 'true' } : { to },
        undefined,
        signal,
      );
      const body = await readBody(buildV1Url(baseUrl, messagesSegments), () =>
        res.json(),
      );
      return schemas.clearMessagesResponse.parse(body);
    }

    // The run fixture's inbox shares the app inbox with every other test, so
    // an unscoped read, wait or clear would reach their mail. It refuses
    // before any request and points at the scoped door.
    function refuseIfFixture(verb: string): void {
      if (isFixtureHandle(handle)) {
        throw new MailstestScopeError(
          `mailstest: ${verb} on the run fixture's inbox would reach other tests' mail — name \`to\` with inbox.recipient(address).${verb}`,
        );
      }
    }

    const handle: InboxHandle = {
      id: inboxId,
      recipient(address: string): RecipientHandle {
        return {
          inboxId,
          address,
          dashboardUrl: `${baseUrl.replace(/\/$/, '')}/inboxes/${encodeURIComponent(inboxId)}?to=${encodeURIComponent(address)}`,
          listMessagesPage: (options) => page(address, options),
          listMessages: (options = {}) => all(address, options.signal),
          waitForEmail: (options) => wait(address, options),
          clear: (options = {}) => clearMessages(address, options.signal),
        };
      },
      async listMessagesPage(options = {}) {
        refuseIfFixture('listMessagesPage');
        return page(undefined, options);
      },
      async listMessages(options = {}) {
        refuseIfFixture('listMessages');
        return all(undefined, options.signal);
      },
      getMessage,
      async getLinks(
        messageId: string,
        options: { signal?: AbortSignal } = {},
      ) {
        const detail = await getMessage(messageId, options);
        assertDecoded(detail);
        return { links: extractLinks(detail) };
      },
      async getCodes(
        messageId: string,
        pattern: string | RegExp,
        options: { signal?: AbortSignal } = {},
      ) {
        const detail = await getMessage(messageId, options);
        assertDecoded(detail);
        return { codes: extractCodes(detail, pattern) };
      },
      async getRaw(messageId: string) {
        return requestRaw([...messagesSegments, messageId, 'raw']);
      },
      async clear() {
        refuseIfFixture('clear');
        return clearMessages(undefined);
      },
      async deleteMessage(messageId: string) {
        const segments = [...messagesSegments, messageId];
        const res = await request(segments, 'DELETE');
        const body = await readBody(buildV1Url(baseUrl, segments), () =>
          res.json(),
        );
        schemas.deleteMessageResponse.parse(body);
      },
      async setPinned(messageId: string, pinned: boolean) {
        const segments = [...messagesSegments, messageId];
        const res = await request(segments, 'PATCH', undefined, { pinned });
        const body = await readBody(buildV1Url(baseUrl, segments), () =>
          res.json(),
        );
        return schemas.setPinnedResponse.parse(body);
      },
      async waitForEmail(options) {
        refuseIfFixture('waitForEmail');
        return wait(undefined, options);
      },
      redactSecrets(text: string) {
        return scrub(text);
      },
    };
    return handle;
  }

  return {
    async listInboxes() {
      const segments = ['inboxes'];
      const res = await request(segments);
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      return schemas.listInboxesResponse.parse(body).inboxes;
    },
    // Cast because the declared verb is OVERLOADED (an issuance without an
    // idempotency key, either shape with one) while one implementation serves
    // both; the runtime check below is what makes the narrower overload true.
    createInbox: (async ({
      name,
      expiresIn,
      maxUses,
      idempotencyKey,
      signal,
    }: {
      name: string;
      expiresIn?: number;
      maxUses?: number;
      /**
       * A key of the caller's own naming this request: repeating the
       * identical create with it answers the inbox the first attempt made —
       * its identity, with `replayed` true and `password` null — instead of
       * making a second.
       */
      idempotencyKey?: string;
      signal?: AbortSignal;
    }) => {
      const segments = ['inboxes'];
      // Absent fields stay absent on the wire: the create's body is strict,
      // and an explicit undefined would serialize to nothing anyway — but a
      // null would be a validation refusal.
      const payload: Record<string, unknown> = { name };
      if (expiresIn !== undefined) payload.expiresIn = expiresIn;
      if (maxUses !== undefined) payload.maxUses = maxUses;
      if (idempotencyKey !== undefined) {
        payload.idempotencyKey = idempotencyKey;
      }
      const res = await request(segments, 'POST', undefined, payload, signal);
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      const reveal = schemas.credentialRevealResponse.parse(body);
      // A secret this client just handed out is one it must never echo back:
      // registered here rather than by the caller, so every create is covered
      // whether or not whoever called it remembered. A replay carries none —
      // the password was the act's single exposure — so there is nothing to
      // register for one.
      if (reveal.password !== null) protect(reveal.password);
      // Without a key there is nothing for the platform to replay, so an
      // answer that claims to be one is a broken contract rather than a state
      // a caller has to handle.
      if (idempotencyKey === undefined && reveal.replayed) {
        throw new Error(
          'mailstest: the create answered a replay for a request that declared no idempotency key',
        );
      }
      return reveal;
    }) as MailstestClient['createInbox'],
    async deleteInbox(
      inboxId: string,
      { confirmName, signal }: { confirmName: string; signal?: AbortSignal },
    ) {
      const segments = ['inboxes', inboxId];
      const res = await request(
        segments,
        'DELETE',
        undefined,
        { confirmName },
        signal,
      );
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      schemas.deleteInboxResponse.parse(body);
    },
    // Overloaded for the same reason as `createInbox` above.
    mintRunKey: (async ({
      name,
      expiresIn,
      idempotencyKey,
      signal,
    }: {
      name: string;
      expiresIn: number;
      /** As on the create: a repeat with the same key answers the key the first attempt minted, `replayed` true and `key` null. */
      idempotencyKey?: string;
      signal?: AbortSignal;
    }) => {
      const segments = ['keys'];
      const res = await request(
        segments,
        'POST',
        undefined,
        idempotencyKey === undefined
          ? { name, expiresIn }
          : { name, expiresIn, idempotencyKey },
        signal,
      );
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      const reveal = schemas.apiKeyRevealResponse.parse(body);
      // Same rule as the create's password: the key this client just minted
      // is a secret it holds now, so it scrubs it from anything it says. A
      // replay mints nothing and carries nothing to scrub.
      if (reveal.key !== null) protect(reveal.key);
      if (idempotencyKey === undefined && reveal.replayed) {
        throw new Error(
          'mailstest: the mint answered a replay for a request that declared no idempotency key',
        );
      }
      return reveal;
    }) as MailstestClient['mintRunKey'],
    async revokeRunKey(
      keyId: string,
      { signal }: { signal?: AbortSignal } = {},
    ) {
      const segments = ['keys', keyId];
      const res = await request(
        segments,
        'DELETE',
        undefined,
        undefined,
        signal,
      );
      const body = await readBody(buildV1Url(baseUrl, segments), () =>
        res.json(),
      );
      return schemas.revokeApiKeyResponse.parse(body);
    },
    inbox(inboxId: string) {
      return makeInboxHandle(inboxId);
    },
    protectSecret(secret: string) {
      protect(secret);
    },
  };
}
