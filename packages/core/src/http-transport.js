import { AuthError, NetworkError } from './sync-client.js';

/**
 * Transport for the server's POST /v1/sync.
 * @param {{ baseUrl: string, token: string, fetch?: typeof fetch, timeoutMs?: number }} opts
 */
export function httpTransport({ baseUrl, token, fetch: doFetch = globalThis.fetch.bind(globalThis), timeoutMs = 20_000 }) {
  const url = new URL('/v1/sync', baseUrl).toString();
  return {
    async sync(body) {
      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new NetworkError(err?.name === 'TimeoutError' ? 'sync timed out' : 'server unreachable');
      }
      if (res.status === 401) throw new AuthError('the server refused this device\'s token');
      if (res.status >= 500 || res.status === 429) throw new NetworkError(`server busy (${res.status})`);
      if (!res.ok) throw new Error(`sync failed: ${res.status} ${await res.text().catch(() => '')}`.trim());
      return res.json();
    },
  };
}
