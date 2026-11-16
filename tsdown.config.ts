import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/client.ts', 'src/fixtures.ts'],
  format: 'esm',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  dts: true,
  outExtensions: () => ({ js: '.js' }),
  // zod is a dependency and stays external; @playwright/test is a peer and is
  // never bundled.
  deps: { neverBundle: ['@playwright/test'] },
});
