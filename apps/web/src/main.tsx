import { StrictMode, useMemo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toasty } from '@cloudflare/kumo/components/toast';
import { KumoLocaleProvider } from '@cloudflare/kumo/utils';
import { useTranslation } from 'react-i18next';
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

/** Kumo's own words (the "(optional)" mark, dialog close, breadcrumb copy) in the interface language. */
function KumoLocale({ children }: { children: ReactNode }) {
  const { t, i18n: { language } } = useTranslation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: t keeps its identity across language changes
  const translations = useMemo(() => ({
    breadcrumbs: { label: t('breadcrumb'), copy: t('copy'), copyTooltip: t('copyHint') },
    label: { optional: t('optionalMark'), tooltip: t('moreInfo') },
    layerDialog: { close: t('close'), cancel: t('cancel') },
  }), [t, language]);
  return <KumoLocaleProvider translations={translations}>{children}</KumoLocaleProvider>;
}

void i18n.then(() => {
  createRoot(root).render(
    <StrictMode>
      <ThemeProvider>
        <DensityProvider>
          <QueryClientProvider client={queryClient}>
            <KumoLocale>
              <Toasty toastManager={toasts}>
                <RouterProvider router={router} />
              </Toasty>
            </KumoLocale>
          </QueryClientProvider>
        </DensityProvider>
      </ThemeProvider>
    </StrictMode>,
  );
});
