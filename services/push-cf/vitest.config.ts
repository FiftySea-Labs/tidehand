import { createRequire } from 'node:module';
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

const requireFromHere = createRequire(import.meta.url);
const requireFromVitest = createRequire(requireFromHere.resolve('vitest/package.json'));

export default defineWorkersConfig({
  resolve: {
    alias: {
      '@vitest/spy': requireFromVitest.resolve('@vitest/spy'),
    },
  },
  test: {
    poolOptions: {
      workers: {
        wrangler: {
          configPath: './wrangler.jsonc',
          environment: 'staging',
        },
      },
    },
  },
});
