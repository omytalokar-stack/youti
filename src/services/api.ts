const configuredApiUrl = import.meta.env.VITE_API_URL?.trim().replace(/\/+$/, '');
const API_BASE_URL = configuredApiUrl
  ? configuredApiUrl.endsWith('/api')
    ? configuredApiUrl
    : `${configuredApiUrl}/api`
  : '/api';
const API_ORIGIN = configuredApiUrl
  ? configuredApiUrl.endsWith('/api')
    ? configuredApiUrl.slice(0, -4)
    : configuredApiUrl
  : '';

export function apiResourceUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_ORIGIN}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    throw new Error('Cannot reach the Dimag backend. Check that the server is running and try again.', {
      cause: error,
    });
  }

  const result = await response.json().catch(() => ({})) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(result.error || `Backend request failed (${response.status}).`);
  }
  return result;
}
