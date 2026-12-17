import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const apiTarget = process.env.FLAREHUB_API || 'http://localhost:3456';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        codeSplitting: {
          /*
           * Long-lived vendor chunks, so an app update does not invalidate framework code. A higher priority claims
           * shared dependencies first (react-i18next and kumo both import React).
           *
           * Icons have no group on purpose. Each is a small module with all six weights; one chunk of all of them
           * was 400 KB on every first load. Left to automatic chunking they travel with the pages that draw them,
           * which measured smaller on first load than any grouping of them.
           */
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 50 },
            { name: 'router', test: /[\\/]node_modules[\\/]@tanstack[\\/]/, priority: 40 },
            { name: 'i18n', test: /[\\/]node_modules[\\/](i18next|react-i18next)[\\/]/, priority: 30 },
            { name: 'kumo', test: /[\\/]node_modules[\\/](@cloudflare[\\/]kumo|@base-ui|@floating-ui)[\\/]/, priority: 20 },
          ],
        },
      },
    },
  },
  server: {
    // FLAREHUB_API points the dev server at another backend, e.g. the mock-data demo (`pnpm --filter @flarehub/server demo`).
    // Anchored patterns: a bare '/api' prefix would also send SPA routes such as /api-tokens to the backend.
    proxy: {
      '^/api(/|$)': apiTarget,
      '^/mcp(/|$)': apiTarget,
    },
  },
});
