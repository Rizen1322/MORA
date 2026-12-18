export const clipSeconds = 15;
const rate = 44100;
const frameBytes = 4; // Stereo, signed 16-bit.

export function clipStart(duration: number, position: number) {
  return Math.max(0, Math.min(Number.isFinite(position) ? position : 0, duration - clipSeconds));
}

export function clipWav(pcm: ArrayBuffer) {
  const size = pcm.byteLength;
  if (!size || size % frameBytes || size > clipSeconds * rate * frameBytes) throw new Error('Invalid PCM');
  const bytes = new Uint8Array(44 + size);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, name: string) => bytes.set(new TextEncoder().encode(name), at);
  tag(0, 'RIFF');
  view.setUint32(4, size + 36, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * frameBytes, true);
  view.setUint16(32, frameBytes, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, size, true);
  bytes.set(new Uint8Array(pcm), 44);
  // Taper both cuts to avoid clicks.
  const frames = size / frameBytes;
  for (const end of [false, true]) {
    const fade = Math.min(Math.floor(frames / 2), Math.round(rate * (end ? .04 : .012)));
    for (let i = 0; i < fade; i++) {
      const frame = end ? frames - 1 - i : i;
      for (const pos of [44 + frame * frameBytes, 46 + frame * frameBytes]) {
        view.setInt16(pos, Math.round(view.getInt16(pos, true) * i / fade), true);
      }
    }
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

export async function fetchClip(id: string, start: number, signal: AbortSignal) {
  const frames = rate * clipSeconds;
  const url = `/api/tracks/${encodeURIComponent(id)}/pcm?sr=${rate}&start=${Math.round(start * rate)}&frames=${frames}&format=s16le`;
  const response = await fetch(url, { signal });
  if (!response.ok || response.headers.get('X-PCM-Format') !== 's16le') throw new Error('Clip unavailable');
  const pcm = await response.arrayBuffer();
  if (pcm.byteLength < frames * frameBytes && response.headers.get('X-Complete') !== '1') throw new Error('Incomplete clip');
  return clipWav(pcm);
}

// Only rebuild public track links, never copy local paths, private tokens or query parameters.
export function trackLink(source: string | null) {
  if (!source) return null;
  try {
    const { hostname, pathname, searchParams, protocol } = new URL(source);
    if (protocol !== 'https:') return null;
    if (hostname === 'music.yandex.ru' && /^\/(?:album\/\d+\/)?track\/\d+$/.test(pathname)) return 'https://music.yandex.ru' + pathname;
    const id = hostname === 'youtu.be' ? pathname.slice(1)
      : /^(?:(?:www|music)\.)?youtube\.com$/.test(hostname) && pathname === '/watch' ? searchParams.get('v') : null;
    if (id && /^[\w-]{11}$/.test(id)) return 'https://www.youtube.com/watch?v=' + id;
    if (hostname === 'soundcloud.com' && /^\/[\w-]+\/[\w-]+$/.test(pathname)) return 'https://soundcloud.com' + pathname;
  } catch { return null; }
  return null;
}

export function audioData(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// artwork is the serialized React preview, with text nodes escaped by the DOM.
export function postcardFile(artwork: string, css: string, audio: string, source: string | null, en: boolean) {
  if (!/^data:audio\/wav;base64,[A-Za-z0-9+/]+=*$/.test(audio)) throw new Error('Invalid audio');
  const link = trackLink(source);
  return `<!doctype html><html lang="${en ? 'en' : 'ru'}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MORA · ${en ? 'Music postcard' : 'Музыкальная открытка'}</title>
<style>body{margin:0;padding:24px 12px;background:#161516;color:#fff;font:15px system-ui}main{max-width:390px;margin:auto;text-align:center}audio{display:block;width:100%;margin:16px 0}a{color:inherit}${css}</style></head>
<body><main>${artwork}<audio controls preload="metadata" src="${audio}"></audio>
${link ? '<a rel="noreferrer" href="' + link + '">' + (en ? 'Listen to the full track' : 'Послушать трек целиком') + '</a>' : ''}</main></body></html>`;
}
