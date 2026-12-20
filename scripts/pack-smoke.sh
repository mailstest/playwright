#!/bin/sh
# The SDK installs from its packed tarball into a suite outside the source
# tree. Every entry loads under ESM and through CommonJS `require`, an ESM
# consumer type-checks against every entry, and so does a CommonJS one on
# TypeScript 5's `module: commonjs`, the tarball carries the license,
# and the installed client names its own version in its User-Agent. Needs the
# npm registry: the suite installs zod and @playwright/test from it, as a
# user's suite would. Run under `pnpm exec`, which puts `tsc` on PATH.
#
# Usage: pack-smoke.sh [tarball] — without one, the SDK is packed here first.
set -eu
sdk=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [ $# -gt 0 ]; then
  tgz=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
else
  # Pack the SDK the way a publish packs it
  (cd "$sdk" && pnpm pack --pack-destination "$work" >/dev/null)
  tgz=$(ls "$work"/*.tgz)
fi

# npm and pnpm pack a root LICENSE on their own; the tarball must carry it
tar -tzf "$tgz" | grep -qx package/LICENSE || {
  echo 'pack-smoke: the tarball carries no package/LICENSE' >&2
  exit 1
}

# Install the tarball beside @playwright/test into an empty project outside
# the source tree, with TypeScript 5 for the CommonJS check at the end
mkdir "$work/suite"
cd "$work/suite"
echo '{ "name": "suite", "private": true }' >package.json
npm install --no-audit --no-fund --loglevel=error "$tgz" \
  @playwright/test@1.64.1 @types/node@26.6.6 typescript@5.9.3

# Load every entry under ESM and through a CommonJS require
node --input-type=module -e "
await import('@mailstest/playwright');
await import('@mailstest/playwright/client');
await import('@mailstest/playwright/fixtures');"
node -e "
require('@mailstest/playwright');
require('@mailstest/playwright/client');
require('@mailstest/playwright/fixtures');"

# The installed client sends the User-Agent of the version it was installed
# as: a build older than its manifest fails here
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { createClient } from '@mailstest/playwright/client';
const { version } = JSON.parse(readFileSync('node_modules/@mailstest/playwright/package.json', 'utf8'));
const want = 'mailstest-playwright/' + version + ' node/' + process.versions.node.split('.')[0];
let got;
const fetchImpl = async (_url, init) => {
  got = new Headers(init.headers).get('user-agent');
  return Response.json({ inboxes: [], limits: { ring: 100, retentionDays: 7, inboxes: 1, maxMessageBytes: 1 } });
};
await createClient({ baseUrl: 'http://sdk.test', apiKey: 'k', fetchImpl }).listInboxes();
if (got !== want) {
  console.error('pack-smoke: User-Agent ' + got + ', expected ' + want);
  process.exit(1);
}"

# Type-check a consumer against every entry's types. Each entry carries one
# @ts-expect-error on a call or assignment its real types refuse: an entry
# typed `any` would leave its directive unused, which fails the check. The
# response types derive from zod's `z.infer`; --skipLibCheck hides an
# unresolved `zod` import in a .d.ts as `any`, and the unrelated-value
# assignments below are what catch it
cat >check.mts <<'EOF'
import { createClient, expect, type ApiKeyIssuance, type ApiKeyReveal, type InboxCredentials, type InboxIssuance, type InboxSummary, type MailstestApiError, type MailstestClient, MailstestScopeError, type RecipientHandle, type MessageDetail, type MessageSummary, type WaitResult } from '@mailstest/playwright';
import { createClient as createBareClient } from '@mailstest/playwright/client';
import { composeAddress, type MailstestOptions, type MailstestRun, mailstestFixtures } from '@mailstest/playwright/fixtures';

export const client: MailstestClient = createClient({ baseUrl: 'https://app.mailstest.com', apiKey: 'k' });
export const options: MailstestOptions = { mailstestConfig: { baseUrl: 'https://app.mailstest.com', apiKey: 'k', inboxId: 'i' } };
export const used = [expect, mailstestFixtures, MailstestScopeError, composeAddress];
export const recipient: RecipientHandle = client.inbox('i').recipient('t@example.com');
export const run: MailstestRun = { inbox: client.inbox('i'), address: 'a' };
// @ts-expect-error '.': the matcher takes `to` as a plain string, never a number
export const bad = expect(client.inbox('i')).toReceiveEmail({ to: 1 });
// @ts-expect-error a number is no InboxSummary
export const n1: InboxSummary = 42;
// @ts-expect-error a number is no MessageSummary
export const n2: MessageSummary = 42;
// @ts-expect-error a number is no MessageDetail
export const n3: MessageDetail = 42;
// @ts-expect-error a number is no WaitResult
export const n4: WaitResult = 42;
// @ts-expect-error a number is no InboxCredentials
export const n5: InboxCredentials = 42;
// @ts-expect-error a number is no InboxIssuance
export const n6: InboxIssuance = 42;
// @ts-expect-error a number is no ApiKeyIssuance
export const n7: ApiKeyIssuance = 42;
// @ts-expect-error a number is no ApiKeyReveal
export const n8: ApiKeyReveal = 42;
// The wait's count and the API error's code are typed: a .d.ts that drops
// either fails the first line of its pair, one that widens it to `any` leaves
// the second's directive unused
export const count: number | undefined = (null as unknown as WaitResult).evicted;
// @ts-expect-error `evicted` is a number, never a string
export const countText: string = (null as unknown as WaitResult).evicted;
export const code: string | undefined = (null as unknown as MailstestApiError).code;
// @ts-expect-error `code` is a string, never a number
export const codeNumber: number = (null as unknown as MailstestApiError).code;
// @ts-expect-error '.': a client is built from a base URL and a key, never from a key alone
createClient({ apiKey: 'k' });
// @ts-expect-error '/client': a client is built from a base URL and a key, never from a key alone
createBareClient({ apiKey: 'k' });
// @ts-expect-error '/fixtures': the run fixture is configured with a base URL and a key, never a key alone
export const keyOnly: MailstestOptions = { mailstestConfig: { apiKey: 'k', inboxId: 'i' } };
EOF
tsc --noEmit --strict --skipLibCheck --module nodenext --moduleResolution nodenext check.mts

# The same DTO guard for a CommonJS consumer (.cts)
cat >check.cts <<'EOF'
import type { InboxCredentials, InboxSummary, MailstestApiError, MessageDetail, MessageSummary, WaitResult } from '@mailstest/playwright';
// @ts-expect-error a number is no InboxSummary
export const c1: InboxSummary = 42;
// @ts-expect-error a number is no MessageSummary
export const c2: MessageSummary = 42;
// @ts-expect-error a number is no MessageDetail
export const c3: MessageDetail = 42;
// @ts-expect-error a number is no WaitResult
export const c4: WaitResult = 42;
// @ts-expect-error a number is no InboxCredentials
export const c5: InboxCredentials = 42;
export const c6: number | undefined = (null as unknown as WaitResult).evicted;
// @ts-expect-error `evicted` is a number, never a string
export const c7: string = (null as unknown as WaitResult).evicted;
export const c8: string | undefined = (null as unknown as MailstestApiError).code;
// @ts-expect-error `code` is a string, never a number
export const c9: number = (null as unknown as MailstestApiError).code;
EOF
tsc --noEmit --strict --skipLibCheck --module nodenext --moduleResolution nodenext check.cts

# A CommonJS suite on TypeScript 5 under `module: commonjs`, whose default
# resolution, node10, reads no `exports`: the manifest's `types` and
# `typesVersions` resolve every entry there
cat >check-cjs.ts <<'EOF'
import { test as base } from '@playwright/test';
import type { MessageSummary } from '@mailstest/playwright';
import { createClient } from '@mailstest/playwright/client';
import { type MailstestOptions, mailstestFixtures } from '@mailstest/playwright/fixtures';
export const test = base.extend(mailstestFixtures);
export const options: MailstestOptions = { mailstestConfig: { baseUrl: 'https://app.mailstest.com', apiKey: 'k', inboxId: 'i' } };
// @ts-expect-error a client is built from a base URL and a key, never from a key alone
createClient({ apiKey: 'k' });
// @ts-expect-error a number is no MessageSummary
export const s1: MessageSummary = 42;
EOF
./node_modules/.bin/tsc --noEmit --strict --skipLibCheck --module commonjs check-cjs.ts

echo 'pack-smoke: @mailstest/playwright installs, loads, type-checks and names its version outside the source tree'
