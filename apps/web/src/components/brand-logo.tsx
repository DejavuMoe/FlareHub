import { useId } from 'react';
import { useTranslation } from 'react-i18next';

export const REPOSITORY_URL = 'https://github.com/DejavuMoe/FlareHub';

/**
 * FlareHub mark: a warm orange→amber tile carrying a white edge cloud with a three-node hub inside
 * and a small flare spark. Drawn on a 32-unit grid so it stays crisp at 14/16/24/32/48px.
 * Mirrors `public/favicon.svg`.
 */
export function BrandMark({ size = 32, className = '', title }: { size?: number; className?: string; title?: string }) {
  const gradient = 'fh-mark-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return <svg
    viewBox="0 0 32 32" width={size} height={size} className={'shrink-0 ' + className}
    role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} focusable="false"
  >
    <defs>
      <linearGradient id={gradient} x1="4" y1="2" x2="28" y2="30" gradientUnits="userSpaceOnUse">
        <stop offset="0" stopColor="#FFB13B" />
        <stop offset="0.55" stopColor="#F6821F" />
        <stop offset="1" stopColor="#E8590C" />
      </linearGradient>
    </defs>
    <rect width="32" height="32" rx="8" fill={`url(#${gradient})`} />
    <path fill="#FFF" d="M25.5 4.6l.85 2.05 2.05.85-2.05.85-.85 2.05-.85-2.05-2.05-.85 2.05-.85z" />
    <g fill="#FFF">
      <circle cx="11.5" cy="18.5" r="4.5" />
      <circle cx="17.5" cy="14.5" r="6" />
      <circle cx="23" cy="18.5" r="4.2" />
      <rect x="7" y="17.5" width="20.2" height="5.5" rx="2.75" />
    </g>
    <g fill="#F07A19">
      <path d="M11.6 19.6h10.8M17 19.6v-4.9" fill="none" stroke="#F07A19" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="11.6" cy="19.6" r="1.45" />
      <circle cx="22.4" cy="19.6" r="1.45" />
      <circle cx="17" cy="14.4" r="1.3" />
      <circle cx="17" cy="19.6" r="2.3" />
    </g>
  </svg>;
}

/** Mark + "FlareHub" logotype, used in the sidebar header and on the sign-in / setup pages. */
export function BrandWordmark({ size = 28, className = '' }: { size?: number; className?: string }) {
  return <span className={'inline-flex items-center gap-2.5 whitespace-nowrap font-semibold tracking-tight ' + className}>
    <BrandMark size={size} />
    <span className="text-[1.05rem] leading-none">
      Flare<span className="brand-accent">Hub</span>
    </span>
  </span>;
}

/** Understated "Powered by FlareHub" footer for the app shell and auth pages. */
export function PoweredByFooter({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return <footer className={'flex items-center justify-center py-4 text-xs text-kumo-subtle ' + className}>
    <a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 no-underline transition-colors hover:text-kumo-default">
      {t('poweredBy')}
      <BrandMark size={14} />
      <span className="font-medium text-kumo-default">FlareHub</span>
    </a>
  </footer>;
}
