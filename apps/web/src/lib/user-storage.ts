/**
 * Browser storage that belongs to the signed-in user rather than to the browser: recently opened zones, the last
 * account worked on. Two people sharing a browser profile do not see each other's trail, and one person's
 * remembered account is never offered to someone who may not even have access to it.
 *
 * Appearance settings (theme, language, density) stay per browser; see `preferences.tsx`.
 */
let currentUser: string | undefined;
const listeners = new Set<() => void>();
/** Keys from before storage was per user. Nobody can tell whose they were, so they are dropped. */
const LEGACY_KEYS = ['flarehub.recentZones', 'flarehub.account'];

const keyOf = (name: string) => (currentUser ? `flarehub.user.${currentUser}.${name}` : undefined);

/** Points user storage at the signed-in user. Safe to call on every render. */
export function setStorageUser(userId: string | undefined) {
  if (userId === currentUser) return;
  currentUser = userId;
  try {
    for (const key of LEGACY_KEYS) localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
  for (const listener of listeners) listener();
}

/** Runs `listener` when another user signs in, so in-memory copies of stored values can be dropped. */
export function onStorageUserChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readUserItem(name: string): string | null {
  const key = keyOf(name);
  if (!key) return null;
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeUserItem(name: string, value: string) {
  const key = keyOf(name);
  if (!key) return;
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

/**
 * Where to go after signing in: the page the person was on when the session ended. Only paths inside the app are
 * accepted, so a crafted `/login?next=…` link cannot send anyone to another site.
 */
export function safeReturnPath(next: string | undefined): string | undefined {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return undefined;
  if (/[\u0000-\u001f]/.test(next)) return undefined;
  const path = next.split(/[?#]/)[0]!;
  if (path === '/' || path === '/login' || path === '/setup') return undefined;
  return next;
}
