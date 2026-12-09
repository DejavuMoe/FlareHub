/**
 * Marks whichever element is scrolling with `data-scrolling` for a short moment, so the auto-hiding
 * scrollbars in index.css can fade in during active scroll (not only on hover). One passive, capturing
 * listener for the whole document — no per-component wiring.
 */
export function trackScrollActivity(idleMs = 900) {
  const timers = new WeakMap<Element, number>();
  function onScroll(event: Event) {
    const target = event.target;
    const element = target === document || target === window ? document.documentElement
      : target instanceof Element ? target : null;
    if (!element) return;
    if (!element.hasAttribute('data-scrolling')) element.setAttribute('data-scrolling', '');
    window.clearTimeout(timers.get(element));
    timers.set(element, window.setTimeout(() => element.removeAttribute('data-scrolling'), idleMs));
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return () => document.removeEventListener('scroll', onScroll, { capture: true });
}
