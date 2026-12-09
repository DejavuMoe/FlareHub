/**
 * Single-key shortcuts are declared on the element they trigger:
 *
 *   <Button {...hotkey('c')} onClick={add}>Add record</Button>
 *
 * The global key handler (components/keyboard) clicks the matching element of the topmost layer (an open
 * dialog, else the page), the hover hint shows the key, and the shortcut sheet lists it. Nothing to register
 * and nothing to keep in sync.
 */
export function hotkey(key: string) {
  return { 'data-hotkey': key.toLowerCase(), 'aria-keyshortcuts': key.toUpperCase() } as const;
}

/** Marks the control a row shortcut triggers: Enter / E → `edit` or `open`, Delete / # → `delete`. */
export function rowAction(kind: 'open' | 'edit' | 'delete') {
  return { 'data-row-action': kind } as const;
}

/** "Go to" sequences: press G, then the key. Keys are stable across languages. */
export const GO_KEYS: Record<string, string> = {
  z: 'zones', s: 'reverseSearch', b: 'blueprints', d: 'driftDetection', w: 'workers', p: 'pages', k: 'kv', q: 'd1', r: 'r2',
  t: 'tunnels', e: 'emailRouting', a: 'openapi', m: 'mcp', n: 'notifications', c: 'credentials', u: 'rbac', l: 'audit', y: 'security',
};

export function goKeyFor(navKey: string) {
  return Object.entries(GO_KEYS).find(([, value]) => value === navKey)?.[0];
}
