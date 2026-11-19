# @mailstest/playwright

Catch the email your app sends in a Playwright test and assert on it: an
address per test, a blocking wait, one matcher. Mail sent to mailstest is
captured and never delivered anywhere.

## Quickstart

```sh
npm install -D @mailstest/playwright @playwright/test
```

```ts
import { test as base } from '@playwright/test';
import { expect } from '@mailstest/playwright';
import { mailstestFixtures } from '@mailstest/playwright/fixtures';

const test = base.extend(mailstestFixtures);
test.use({ mailstestConfig: { baseUrl: process.env.MAILSTEST_BASE_URL!, apiKey: process.env.MAILSTEST_API_KEY!, inboxId: process.env.MAILSTEST_INBOX_ID! } });

test('sign-up sends a confirmation', async ({ page, mailstest }) => {
  await page.goto('/signup'); await page.getByLabel('Email').fill(mailstest.address); await page.getByRole('button', { name: 'Sign up' }).click();
  await expect(mailstest.inbox).toReceiveEmail({ to: mailstest.address, subject: /Confirm/ });
});
```

Set the three `MAILSTEST_*` variables as the docs show, and run
`npx playwright test`. Your app sends its confirmation to `mailstest.address`,
and the assertion passes when that email arrives. Keep the test timeout above
the wait's 30 seconds (`timeout: 60_000` in the Playwright config), so a slow
email fails on the wait, with its details, not on the test's clock.

First create an inbox and a workspace API key in the mailstest dashboard, and
point your app's mailer at the inbox: the Quickstart shows how.

- Quickstart: https://docs.mailstest.com
- Reference: https://docs.mailstest.com/sdk

## License and source

MIT. [github.com/mailstest/playwright](https://github.com/mailstest/playwright)
is a one-way mirror of the SDK's source, and each version is published from it
with npm provenance. Issues are welcome there, and pull requests are not
merged. Versions follow 0.x semver: a breaking change bumps the minor version.
