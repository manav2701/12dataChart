/**
 * Which symbol the screen is on.
 *
 * The assistant needs this to address a command, and used to read it off
 * `window.__aether`, a handle the chart published for anyone on the page
 * to find. That was convenient and wrong: the brief asks that raw series
 * and chart internals stay out of globals and DOM nodes, and a debug
 * handle hanging off `window` is the exact thing it is asking about. A
 * script on this page, or a browser extension, could read the whole
 * series through it.
 *
 * This is a module-scoped variable instead. Same convenience, reachable
 * only by code that imports it, and it carries one string rather than a
 * live reference to the engine and 200,000 bars.
 */
let symbol = 'BTC-USD';

export function setCurrentSymbol(s: string) {
  symbol = s;
}

/** Slug form, e.g. BTC-USD. */
export function currentSymbol() {
  return symbol;
}

/** Display form, e.g. BTC/USD. */
export function currentPair() {
  return symbol.includes('/') ? symbol : symbol.replace('-', '/');
}
