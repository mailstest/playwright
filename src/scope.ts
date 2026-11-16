// Internal module, not in package.json exports. The run fixture marks the
// inbox handle it hands a test; the client and the matcher read the mark. A
// WeakSet rather than a field keeps the mark off the public surface — a test
// cannot clear it, and a handle it never touched carries no trace of it.
const fixtureHandles = new WeakSet<object>();

export function markFixtureHandle(handle: object): void {
  fixtureHandles.add(handle);
}

export function isFixtureHandle(handle: object): boolean {
  return fixtureHandles.has(handle);
}
