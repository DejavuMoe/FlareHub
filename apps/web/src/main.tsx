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
