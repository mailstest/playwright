/**
 * The run-scoped Playwright fixture.
 *
 * One test is one address on the app's one inbox. Setup sends no request: it
 * composes an address no other test shares and hands the test the inbox beside
 * it. Teardown is one call, the scoped clear of that address's mail, or none
 * after a failed test, whose mail stays for a person to read. Nothing else is
 * made, so a killed worker or a cancelled build leaves only mail that the
 * inbox's own ring and retention remove.
 *
 * Two plain functions carry the whole run — `provisionRun` and `teardownRun`,
 * neither importing Playwright — and the `extend` wiring below is a thin
 * wrapper over them. That split is deliberate: the package's unit lane drives
 * the functions with an injected transport, and a scenario that must observe a
 * teardown's own outcome (which Playwright's fixture lifecycle hides from the
 * body it brackets) drives them too.
 */
import type { Fixtures } from '@playwright/test';
import {
  createClient,
  type InboxHandle,
  MailstestApiError,
  redactSecret,
} from './client.js';
import { markFixtureHandle } from './scope.js';

/** The domain of a fixture address when the suite names none: reserved by RFC 2606, so nothing real is ever reached. */
export const DEFAULT_ADDRESS_DOMAIN = 'example.com';

/**
 * How long the one request the fixture makes — the teardown's clear — may take
 * before the fixture gives up on it. A server that accepts the connection and
 * never answers would otherwise hold the worker on a teardown nothing bounds;
 * the ordinary request path installs no timer for this verb, so the bound is
 * the fixture's to set.
 */
export const RUN_ACT_TIMEOUT_MS = 10_000;
/**
 * The fixture's own timeout. A test-scoped fixture's teardown shares one fresh
 * slot with the suite's `afterEach` hooks, so without a timeout of its own it
 * spends a budget someone else's hook can exhaust. A fixture's slot is also ONE
 * object across both phases (the runner spreads the setup's description into
 * the teardown's, so `slot.elapsed` accumulates). Setup sends nothing and
 * teardown sends one bounded request: two bounds is the longest path, and
 * covers it with room for the runner's own bookkeeping.
 */
export const FIXTURE_TIMEOUT_MS = 2 * RUN_ACT_TIMEOUT_MS;

export interface MailstestConfig {
  /** Origin of the mailstest deployment. Required. */
  baseUrl: string;
  /** A workspace API key, from the suite's secret store. Required. */
  apiKey: string;
  /** The app's inbox — the one every test shares. Required. */
  inboxId: string;
  /** Domain of the address each test gets. Defaults to example.com; for an app that refuses it at sign-up. */
  addressDomain?: string;
  /**
   * Whether a failed test keeps its mail, for a person to open from the
   * dashboard link in the failure; the inbox's ring and retention remove it.
   * Defaults to true; false clears after every test.
   */
  keepOnFailure?: boolean;
}

/**
 * The option this package adds to a suite's Playwright configuration. A
 * TypeScript `defineConfig` types its `use` block, and a fixture declared in
 * another module does not widen it — so a suite writes
 * `defineConfig<MailstestOptions>({ use: { mailstestConfig: … } })` and the
 * documented setup compiles.
 */
export interface MailstestOptions {
  mailstestConfig: MailstestConfig;
}

/** What a test destructures as `mailstest`. Carries no key material. */
export interface MailstestRun {
  /** The app's inbox. Its unscoped reads and clear refuse: read through `inbox.recipient(address)`. */
  readonly inbox: InboxHandle;
  /** The address no other test shares — the one the app under test sends to. */
  readonly address: string;
}

/** What `provisionRun` answers: the run the fixture yields plus what the teardown needs. */
export interface ProvisionedRun {
  run: MailstestRun;
  /**
   * The teardown's one act, BOUND to the client the fixture made and captured
   * before the test is handed anything. `run.inbox` is the test's to
   * substitute methods on; capturing the function ends that family — what
   * teardown calls was fixed before anything else could reach it.
   */
  clear: (options: { signal: AbortSignal }) => Promise<unknown>;
  address: string;
  /** Scrubs the key from arbitrary text. A closure, never a field: the secret stays as unreachable here as inside a client. */
  redact(text: string): string;
}

/**
 * Raised when a teardown act fails for a reason other than the key or the
 * inbox being gone. Carries every failed act, so one error reports a whole
 * teardown rather than the first thing that broke.
 *
 * The carried errors are REDACTED COPIES, never the originals: a client
 * redacts a response only of the one secret it holds, so a body a server
 * echoed could still carry an inbox's SMTP password when the run key's client
 * raised it. Since a reporter serializes the whole error — this property
 * included — the redaction has to reach the copies, not only the message
 * composed above them.
 */
export class MailstestTeardownError extends Error {
  readonly failures: { act: string; error: unknown }[];
  constructor(
    failures: { act: string; error: unknown }[],
    redact: (text: string) => string,
  ) {
    super(
      redact(
        `mailstest run teardown failed: ${failures
          .map(
            (f) =>
              `${f.act} (${f.error instanceof Error ? f.error.message : String(f.error)})`,
          )
          .join('; ')}`,
      ),
    );
    this.name = 'MailstestTeardownError';
    this.failures = failures.map((f) => ({
      act: f.act,
      error: redactError(f.error, redact),
    }));
  }
}

/**
 * A copy of `error` carrying no secret the redactor knows. A typed API error
 * keeps its status, its body and its URL — everything a caller debugs with —
 * with each of them scrubbed; anything else becomes a plain error over its
 * scrubbed text.
 */
function redactError(
  error: unknown,
  redact: (text: string) => string,
): unknown {
  if (error instanceof MailstestApiError) {
    return new MailstestApiError(
      error.status,
      redact(error.body),
      redact(error.url),
    );
  }
  const copy = new Error(
    redact(error instanceof Error ? error.message : String(error)),
  );
  copy.name = error instanceof Error ? error.name : 'Error';
  return copy;
}

// The secrets that may never reach text the fixture composes. The
// `Authorization` value is the key itself, so redacting the key covers it.
function redactorFor(
  secrets: (string | undefined)[],
): (text: string) => string {
  const present = secrets.filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  return (text: string) =>
    present.reduce((acc, secret) => redactSecret(acc, secret), text);
}

/** Raised before any request when the suite left the fixture unconfigured. */
export class MailstestConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailstestConfigError';
  }
}

/**
 * `t-<title slug>-<10 hex>@<domain>`. The slug is the title folded to ASCII
 * lowercase words and cut so the local part stays inside the 64 characters
 * SMTP allows (2 + 51 + 1 + 10); the random tail is what makes two tests with
 * one title, or one test on two workers, different addresses.
 */
export function composeAddress(
  title: string,
  domain = DEFAULT_ADDRESS_DOMAIN,
): string {
  const slug =
    title
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 51)
      .replace(/^-+|-+$/g, '') || 'test';
  const rand = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  return `t-${slug}-${rand}@${domain}`;
}

function assertConfigured(
  config: MailstestConfig | undefined,
): asserts config is MailstestConfig {
  if (!config) {
    throw new MailstestConfigError(
      'mailstestConfig is not set — give the suite `use: { mailstestConfig: { baseUrl, apiKey, inboxId } }`.',
    );
  }
  if (!config.baseUrl) {
    throw new MailstestConfigError('mailstestConfig.baseUrl is required.');
  }
  if (!config.apiKey) {
    throw new MailstestConfigError('mailstestConfig.apiKey is required.');
  }
  if (!config.inboxId) {
    throw new MailstestConfigError(
      "mailstestConfig.inboxId is required — the app inbox's id, shown in its credential reveal.",
    );
  }
}

/**
 * Composes the test's address and hands back the app's inbox beside it. Sends
 * no request: a misconfigured suite fails here, before anything is spent, and
 * a worker killed after this point has left nothing behind.
 */
export async function provisionRun(
  config: MailstestConfig,
  options: { name: string; actTimeoutMs?: number },
  /**
   * The transport the client uses. A parameter of the seam, never a field of
   * `mailstestConfig`: that config IS the suite-facing Playwright option, and
   * a fetch it could carry would be a test-only path on the shipped surface.
   * Only a direct caller of this function — the package's unit tests, and a
   * test body driving a run itself — passes one; the fixture below never
   * does.
   */
  fetchImpl?: typeof fetch,
): Promise<ProvisionedRun> {
  assertConfigured(config);
  const client = createClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    fetchImpl,
  });
  const inbox = client.inbox(config.inboxId);
  // The mark is what makes the inbox refuse an unscoped read or clear: it is
  // shared with every other test, so only this test's address is its to read.
  markFixtureHandle(inbox);
  const address = composeAddress(options.name, config.addressDomain);
  return {
    run: Object.freeze({ inbox, address }),
    clear: inbox.recipient(address).clear,
    address,
    redact: redactorFor([config.apiKey]),
  };
}

// The platform answering that the key is dead, or that the inbox is gone in
// its own JSON shape, is the work already done. A 404 in any other shape
// (a bare "Not Found") is the platform not knowing the route — a wrong base
// URL, which is a defect to report, not an inbox to presume deleted.
function isGoneAlready(error: unknown): boolean {
  if (!(error instanceof MailstestApiError)) return false;
  if (error.status === 401) return true;
  if (error.status !== 404) return false;
  try {
    return JSON.parse(error.body)?.error === 'not-found';
  } catch {
    return false;
  }
}

/**
 * The run's one act: clear the address's mail, bounded. A refused key and an
 * inbox already gone leave the test's result untouched; anything else is
 * raised as one `MailstestTeardownError`.
 */
export async function teardownRun(
  provisioned: ProvisionedRun,
  /**
   * The bound. A parameter of the seam rather than a suite-facing setting, for
   * the reason the transport is one — only the package's own unit lane needs a
   * value other than the shipped constant.
   */
  { actTimeoutMs = RUN_ACT_TIMEOUT_MS }: { actTimeoutMs?: number } = {},
): Promise<void> {
  try {
    await provisioned.clear({ signal: AbortSignal.timeout(actTimeoutMs) });
  } catch (error) {
    if (isGoneAlready(error)) return;
    throw new MailstestTeardownError(
      [{ act: `clear mail of ${provisioned.address}`, error }],
      provisioned.redact,
    );
  }
}

/**
 * The fixtures a suite composes onto its own `test`:
 *
 *   import { test as base } from '@playwright/test';
 *   import { mailstestFixtures } from '@mailstest/playwright/fixtures';
 *   export const test = base.extend(mailstestFixtures);
 *
 * `mailstestConfig` is an option fixture, so the suite's configuration `use`
 * section sets it once; `test.use` sets it per file as it sets any fixture.
 */
export const mailstestFixtures: Fixtures<{
  mailstestConfig: MailstestConfig;
  mailstest: MailstestRun;
}> = {
  mailstestConfig: [undefined as unknown as MailstestConfig, { option: true }],
  mailstest: [
    async ({ mailstestConfig }, use, testInfo) => {
      const provisioned = await provisionRun(mailstestConfig, {
        name: testInfo.title,
      });
      await use(provisioned.run);
      // The body and its `afterEach` hooks have ended. A `test.fail()` that
      // failed ended as expected, so its mail goes.
      const failed = testInfo.status !== testInfo.expectedStatus;
      if (failed && mailstestConfig.keepOnFailure !== false) return;
      await teardownRun(provisioned);
    },
    { timeout: FIXTURE_TIMEOUT_MS },
  ],
};
