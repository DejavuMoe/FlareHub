import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** Long-lived vendor chunks so app updates do not invalidate framework code, and the entry stays lean. */
const vendorChunks: Array<[string, RegExp]> = [
  ['react', /[\/]node_modules[\/](react|react-dom|scheduler)[\/]/],
  ['router', /[\/]node_modules[\/]@tanstack[\/]/],
  ['i18n', /[\/]node_modules[\/](i18next|react-i18next)[\/]/],
  ['icons', /[\/]node_modules[\/]@phosphor-icons[\/]/],
  ['kumo', /[\/]node_modules[\/](@cloudflare[\/]kumo|@base-ui|@floating-ui)[\/]/],
];

const apiTarget = process.env.FLAREHUB_API || 'http://localhost:3456';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          return vendorChunks.find(([, pattern]) => pattern.test(id))?.[0];
        },
      },
    },
  },
  server: {
    // FLAREHUB_API points the dev server at another backend, e.g. the mock-data demo (`pnpm --filter @flarehub/server demo`).
    proxy: {
      '/api': apiTarget,
      '/mcp': apiTarget,
    },
  },
});
