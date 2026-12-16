import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toasty } from '@cloudflare/kumo/components/toast';
import { toasts } from './lib/toast';
import { router } from './router';
import { queryClient } from './lib/api';
import { DensityProvider, ThemeProvider } from './lib/preferences';
import i18n from './i18n';
import { trackScrollActivity } from './lib/scroll-activity';
import './index.css';
import { z } from 'zod';

// The page's CSP forbids eval. Zod would probe for it with `new Function`, which fails harmlessly but is reported
// as a policy violation; telling it up front keeps the console and any CSP report endpoint clean.
z.config({ jitless: true });

const root = document.getElementById('root');
if (!root) throw new Error('Missing app root');

trackScrollActivity();

void i18n.then(() => {
  createRoot(root).render(
    <StrictMode>
      <ThemeProvider>
        <DensityProvider>
          <QueryClientProvider client={queryClient}>
            <Toasty toastManager={toasts}>
              <RouterProvider router={router} />
            </Toasty>
          </QueryClientProvider>
        </DensityProvider>
      </ThemeProvider>
    </StrictMode>,
  );
});
