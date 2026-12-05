const cache = new Map<string, [number, number, number][]>();
const rawCache = new Map<string, [number, number, number][]>();

async function sampleCoverPalette(url: string): Promise<{ main: [number, number, number]; raw: [number, number, number] }> {
  const img = new Image();
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, 32, 32);
  const d = g.getImageData(0, 0, 32, 32).data;
  // weight saturated mid-bright pixels: they define the cover's character
  let r = 0, gg = 0, b = 0, w = 0;
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2];
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    const sat = mx ? (mx - mn) / mx : 0;
    const lum = (R + G + B) / 3;
    const k = 0.15 + sat * sat * (lum > 30 && lum < 230 ? 1 : 0.2);
    r += R * k; gg += G * k; b += B * k; w += k;
  }
  const raw: [number, number, number] = [r / w, gg / w, b / w];
  let main: [number, number, number] = [...raw];
  const lum = 0.2126 * main[0] + 0.7152 * main[1] + 0.0722 * main[2];
  if (lum > 110) main = main.map((v) => v * (110 / lum)) as [number, number, number];
  return { main, raw };
}

/** Dominant and dark companion colour of an artwork image (same-origin). */
export async function artColors(url: string): Promise<[number, number, number][]> {
  const hit = cache.get(url);
  if (hit) return hit;
  const { main, raw } = await sampleCoverPalette(url);
  const dark = main.map((v) => v * 0.35) as [number, number, number];
  const res = [main.map(Math.round), dark.map(Math.round)] as [number, number, number][];
  cache.set(url, res);
  rawCache.set(url, [raw.map(Math.round) as [number, number, number], dark.map(Math.round) as [number, number, number]]);
  return res;
}

/** Unclamped dominant colour and dark companion for the Dynamic Cover theme. */
export async function rawArtColors(url: string): Promise<[number, number, number][]> {
  const hit = rawCache.get(url);
  if (hit) return hit;
  await artColors(url);
  return rawCache.get(url)!;
}

export function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function rgbToHsl([r, g, b]: [number, number, number]): [number, number, number] {
  const rr = r / 255, gg = g / 255, bb = b / 255;
  const max = Math.max(rr, gg, bb), min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rr) h = ((gg - bb) / d + (gg < bb ? 6 : 0)) / 6;
  else if (max === gg) h = ((bb - rr) / d + 2) / 6;
  else h = ((rr - gg) / d + 4) / 6;
  return [h * 360, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360 / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [Math.round(hue2rgb(hn + 1 / 3) * 255), Math.round(hue2rgb(hn) * 255), Math.round(hue2rgb(hn - 1 / 3) * 255)];
}

const toHex = ([r, g, b]: [number, number, number]) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

export interface DynamicAccentTokens {
  accent: string;
  accentSoft: string;
  accentWash: string;
  onAccent: string;
  accentRgb: [number, number, number];
}

/** Derives WCAG-accessible accent CSS tokens from a cover's dominant RGB. */
export function deriveDynamicAccent(rgb: [number, number, number]): DynamicAccentTokens {
  const [h, s] = rgbToHsl(rgb);
  const sat = s < 0.12 ? 0.15 : Math.min(0.86, Math.max(0.55, s));
  const darkInk: [number, number, number] = [6, 10, 8];
  const lightInk: [number, number, number] = [250, 252, 251];
  const bgDark: [number, number, number] = [10, 13, 12];

  // Pick a lightness that achieves >= 4.5:1 against dark surfaces AND against onAccent.
  let l = 0.64;
  let accentRgb = hslToRgb(h, sat, l);
  while (l < 0.85 && (contrastRatio(accentRgb, darkInk) < 4.5 || contrastRatio(accentRgb, bgDark) < 4.5)) {
    l += 0.03;
    accentRgb = hslToRgb(h, sat, l);
  }
  const onDark = contrastRatio(accentRgb, darkInk);
  const onLight = contrastRatio(accentRgb, lightInk);
  const onAccentRgb = onDark >= onLight ? darkInk : lightInk;

  // Lighter soft tint for text/links on dark surfaces (>= 7:1 contrast where possible).
  let softL = Math.min(0.88, l + 0.14);
  let softRgb = hslToRgb(h, Math.max(0.35, sat * 0.85), softL);
  while (softL < 0.92 && contrastRatio(softRgb, bgDark) < 6) {
    softL += 0.03;
    softRgb = hslToRgb(h, Math.max(0.35, sat * 0.85), softL);
  }

  return {
    accent: toHex(accentRgb),
    accentSoft: toHex(softRgb),
    accentWash: `rgba(${accentRgb[0]}, ${accentRgb[1]}, ${accentRgb[2]}, 0.16)`,
    onAccent: toHex(onAccentRgb),
    accentRgb,
  };
}

/** Deterministic placeholder colours for tracks without artwork. */
export function seedColors(seed: string): [string, string] {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  const hsl = (l: number) => {
    const a = (0.35 * Math.min(l, 1 - l));
    const f = (n: number) => {
      const k = (n + hue / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return `${f(0)} ${f(8)} ${f(4)}`;
  };
  return [hsl(0.32), hsl(0.12)];
}
