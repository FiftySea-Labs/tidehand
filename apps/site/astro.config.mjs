import solidJs from '@astrojs/solid-js';
import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://tidehand.app',
  output: 'static',
  integrations: [solidJs()],
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'zh'],
    routing: {
      prefixDefaultLocale: false,
    },
  },
  build: {
    inlineStylesheets: 'auto',
  },
  vite: {
    server: {
      host: '127.0.0.1',
    },
  },
});
