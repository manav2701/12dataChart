/**
 * How expensive is this chart for an AI agent to read?
 *
 * Every charting library on the rivals list hands its data to JavaScript
 * running inside the same page. None of them hands it to anything else.
 * That distinction is the whole benchmark: an agent is almost never inside
 * the page. It is a model behind an API, a script on another machine, or a
 * tool call in somebody's assistant, and what it can actually obtain from a
 * canvas chart is a screenshot.
 *
 * So we measure the two routes to the same answer, on the same rendered
 * chart, and we measure them rather than assert them:
 *
 *   PIXELS   export the chart canvas as PNG, count the bytes, and convert
 *            to the image-token count a vision model is billed for. Then
 *            compute what the picture can and cannot resolve: the visible
 *            price range divided by the plot height in device pixels is a
 *            hard floor on how precisely ANY model can read a value off it,
 *            however good its eyes are.
 *
 *   JSON     the bytes a structured endpoint returns for the same window,
 *            and the tokens those bytes cost.
 *
 * The precision floor is the number worth arguing about. A screenshot is
 * not a lossy copy of the data; it is a different and much weaker thing.
 */

/** Rough but standard: vision models bill about one token per 750 px². */
export function visionTokens(w: number, h: number): number {
  return Math.round((w * h) / 750);
}

/** Text tokenisers land near 4 bytes a token on dense JSON of numbers. */
export function textTokens(bytes: number): number {
  return Math.round(bytes / 4);
}

export interface PixelCost {
  pngBytes: number;
  cssW: number;
  cssH: number;
  devW: number;
  devH: number;
  tokens: number;
}

/**
 * Find the canvas a library drew into and weigh its PNG.
 *
 * Several of these libraries stack more than one canvas; we take the
 * largest, which is the one with the plot on it. SVG renderers would need
 * a different path, but every engine in this comparison is canvas-based.
 */
export async function pixelCost(host: HTMLElement): Promise<PixelCost | null> {
  const canvases = Array.from(host.querySelectorAll('canvas'));
  if (canvases.length === 0) return null;
  let best = canvases[0];
  for (const c of canvases) if (c.width * c.height > best.width * best.height) best = c;

  const blob: Blob | null = await new Promise((res) => best.toBlob(res, 'image/png'));
  if (!blob) return null;
  const r = best.getBoundingClientRect();
  return {
    pngBytes: blob.size,
    cssW: Math.round(r.width),
    cssH: Math.round(r.height),
    devW: best.width,
    devH: best.height,
    tokens: visionTokens(Math.round(r.width), Math.round(r.height)),
  };
}

/**
 * The smallest price difference a reader can possibly resolve from the
 * picture: one device pixel of plot height, in dollars.
 *
 * This is a property of the image, not of the model looking at it. No
 * amount of reasoning recovers a number the rendering threw away.
 */
export function pricePerPixel(hi: number, lo: number, devH: number): number {
  if (devH <= 0) return NaN;
  return (hi - lo) / devH;
}

/** The JSON a structured endpoint returns for a window of bars. */
export function jsonPayload(
  t: Float64Array, o: Float64Array, h: Float64Array,
  l: Float64Array, c: Float64Array, from: number, to: number,
): string {
  const rows = [];
  for (let i = from; i < to; i++) {
    rows.push({ t: t[i], o: +o[i].toFixed(2), h: +h[i].toFixed(2),
                l: +l[i].toFixed(2), c: +c[i].toFixed(2) });
  }
  return JSON.stringify({ symbol: 'BTC/USD', interval: '1min', candles: rows });
}

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}
