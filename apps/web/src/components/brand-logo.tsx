import { useTranslation } from 'react-i18next';

export const REPOSITORY_URL = 'https://github.com/DejavuMoe/FlareHub';

/**
 * FlareHub mark: a heavy geometric "F" whose arms are cut at the same 55° angle as the orange flare stroke
 * beside it. Flat, two colours, no gradient. The letterform uses `currentColor` so it follows the text colour
 * (light and dark themes); only the flare carries the brand accent. Drawn on a 32-unit grid and legible at 16px.
 * Mirrors `public/favicon.svg`.
 */
export function BrandMark({ size = 24, className = '', title }: { size?: number; className?: string; title?: string }) {
  return <svg
    viewBox="0 0 32 32" width={size} height={size} className={'shrink-0 ' + className}
    role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} focusable="false"
  >
    <path fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round"
      d="M4.6 7.4a3.8 3.8 0 0 1 3.8-3.8h12.4l-4.5 6.4H11.2v4.4h6.8l-4.5 6.4h-2.3v8.6H4.6z" />
    <path className="fh-mark-accent" stroke="var(--fh-accent)" strokeWidth="1.2" strokeLinejoin="round"
      d="M24.2 3.6h4.4l-9 12.8h-4.4z" />
  </svg>;
}

/** Mark + "FlareHub" logotype, used in the sidebar header and on the sign-in / setup pages. */
export function BrandWordmark({ size = 22, className = '' }: { size?: number; className?: string }) {
  return <span className={'inline-flex items-center gap-2 whitespace-nowrap text-kumo-default ' + className}>
    <BrandMark size={size} />
    <span className="text-[0.9875rem] leading-none font-semibold tracking-[-0.01em]">FlareHub</span>
  </span>;
}

/** Understated "Powered by FlareHub" footer for the app shell and auth pages. */
export function PoweredByFooter({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return <footer className={'flex items-center justify-center py-4 text-xs text-kumo-subtle ' + className}>
    <a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 no-underline transition-colors hover:text-kumo-default">
      {t('poweredBy')}
      <BrandMark size={13} />
      <span className="font-medium text-kumo-default">FlareHub</span>
    </a>
  </footer>;
}
