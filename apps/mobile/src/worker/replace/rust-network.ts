// iOS fetch already uses URLSession in JavaScriptCore; the desktop helper cannot run here.
export function networkFetch(input: RequestInfo | URL, init?: RequestInit, maxBytes?: number): Promise<Response> {
  if (maxBytes === undefined) return fetch(input, init);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return Promise.reject(new Error('Invalid HTTP response size limit'));
  const options = { ...init, maxBytes };
  return fetch(input, options);
}
export function rustNetworkEnabled(): boolean { return false; }
export function nativeDownload(..._args: unknown[]): null { return null; }
