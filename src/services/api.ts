const DEFAULT_PRODUCTION_API_URL = 'https://youti-1.onrender.com';
const configuredApiUrl = import.meta.env.VITE_API_URL?.trim().replace(/\/+$/, '');
const API_ORIGIN_URL = import.meta.env.MODE === 'production'
  ? DEFAULT_PRODUCTION_API_URL
  : configuredApiUrl || '';
const API_BASE_URL = API_ORIGIN_URL
  ? API_ORIGIN_URL.endsWith('/api')
    ? API_ORIGIN_URL
    : `${API_ORIGIN_URL}/api`
  : '/api';
const API_ORIGIN = API_ORIGIN_URL
  ? API_ORIGIN_URL.endsWith('/api')
    ? API_ORIGIN_URL.slice(0, -4)
    : API_ORIGIN_URL
  : '';
const API_REQUEST_TIMEOUT_MS = 180_000;

export function apiResourceUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_ORIGIN}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, API_REQUEST_TIMEOUT_MS);
  const externalSignal = options.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    forwardAbort();
  } else {
    externalSignal?.addEventListener('abort', forwardAbort, { once: true });
  }

  try {
    let response: Response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        signal: controller.signal,
        headers: {
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...options.headers,
        },
      });
    } catch (error) {
      if (timedOut) {
        throw new Error('Backend request timed out after 180 seconds. Check Render logs before retrying.', {
          cause: error,
        });
      }
      if (externalSignal?.aborted) {
        throw new Error('Backend request was cancelled before it completed.', { cause: error });
      }
      throw new Error('Cannot reach the Dimag backend. Check the server connection and try again.', {
        cause: error,
      });
    }

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      if (timedOut) {
        throw new Error('Backend request timed out after 180 seconds. Check Render logs before retrying.', {
          cause: error,
        });
      }
      throw new Error(`Could not read the backend response (HTTP ${response.status}).`, { cause: error });
    }

    let result: { error?: string } & T;
    try {
      result = (body ? JSON.parse(body) : {}) as { error?: string } & T;
    } catch (error) {
      if (!response.ok) {
        result = { error: body.slice(0, 1000) } as { error?: string } & T;
      } else {
        throw new Error(`Backend returned an invalid response (HTTP ${response.status}).`, { cause: error });
      }
    }
    if (!response.ok) {
      const message = typeof result.error === 'string' && result.error.trim()
        ? result.error.trim()
        : 'No error details were returned.';
      throw new Error(`Backend request failed (HTTP ${response.status}): ${message}`);
    }
    return result;
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', forwardAbort);
  }
}
