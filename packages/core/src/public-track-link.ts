/** Recognises individual public recordings and rebuilds a URL without query metadata. */
export function publicTrackLink(input: string): { provider: 'youtube' | 'soundcloud'; url: string } | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(url.hostname)) {
      const id = url.hostname === 'youtu.be' ? url.pathname.slice(1).replace(/\/$/, '')
        : url.pathname === '/watch' ? url.searchParams.get('v')
        : url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/)?.[1];
      return id && /^[\w-]{11}$/.test(id) ? { provider: 'youtube', url: `https://www.youtube.com/watch?v=${id}` } : null;
    }
    if (['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'].includes(url.hostname)) {
      const match = url.pathname.match(/^\/([\w-]+)\/([\w-]+)\/?$/);
      if (match && !['discover', 'search', 'you', 'charts', 'pages'].includes(match[1])
        && !['tracks', 'albums', 'sets', 'reposts', 'popular-tracks', 'likes', 'followers', 'following'].includes(match[2])) {
        return { provider: 'soundcloud', url: `https://soundcloud.com/${match[1]}/${match[2]}` };
      }
    }
  } catch { /* A text query need not be a URL. */ }
  return null;
}
