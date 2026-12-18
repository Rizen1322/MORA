import { audioData } from './music-postcard.ts';

// The native encoder expects a single 864 × 1080 RGBA frame. Render the same
// self-contained artwork as the HTML card, scaling long messages to fit.
export async function postcardFrame(artwork: HTMLElement, css: string): Promise<string> {
  const width = 864, height = 1080;
  const copy = artwork.cloneNode(true) as HTMLElement;
  copy.style.cssText = 'width:360px;position:fixed;left:-10000px;top:0';
  document.body.append(copy);
  let cardHeight: number;
  try {
    await Promise.all(Array.from(copy.querySelectorAll('img'), img => img.decode()));
    cardHeight = Math.ceil(copy.getBoundingClientRect().height);
  } finally { copy.remove(); }
  copy.removeAttribute('style');
  const scale = Math.min((width - 72) / 360, (height - 72) / cardHeight);
  const x = (width - 360 * scale) / 2, y = (height - cardHeight * scale) / 2;
  const background = getComputedStyle(artwork).getPropertyValue('--ink').trim();
  const xml = new XMLSerializer().serializeToString(copy);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <foreignObject width="360" height="${cardHeight + 2}" transform="translate(${x} ${y}) scale(${scale})">
      <div xmlns="http://www.w3.org/1999/xhtml"><style>${css}</style>${xml}</div>
    </foreignObject></svg>`;
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  return audioData(new Blob([pixels], { type: 'application/octet-stream' }));
}
