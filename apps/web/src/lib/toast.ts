import { createKumoToastManager } from '@cloudflare/kumo/components/toast';

/**
 * App-wide toast manager. Use for transient success / info feedback instead of inline notices, so a
 * confirmation never pushes page content down.
 *
 *   notify.success(t('saved'))
 *   notify.error(t('failed'), detail)
 */
export const toasts = createKumoToastManager();

function add(variant: 'success' | 'error' | 'warning' | 'info' | undefined, title: string, description?: string) {
  toasts.add({ title, description, variant, timeout: variant === 'error' ? 8000 : 4000 } as Parameters<typeof toasts.add>[0]);
}

export const notify = {
  success: (title: string, description?: string) => add('success', title, description),
  error: (title: string, description?: string) => add('error', title, description),
  info: (title: string, description?: string) => add(undefined, title, description),
  warning: (title: string, description?: string) => add('warning', title, description),
};
