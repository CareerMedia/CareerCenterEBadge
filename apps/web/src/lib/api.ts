let csrfToken: string | null = null;

function readCsrfFromDocument(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)eb_csrf=([^;]*)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim()) || null;
  } catch {
    return match[1].trim() || null;
  }
}

async function fetchCsrfToken(): Promise<string> {
  const response = await fetch('/api/v1/auth/csrf', { credentials: 'include' });
  if (!response.ok) throw new Error('Unable to initialize secure session.');
  const body = (await response.json()) as { csrfToken?: string };
  if (!body.csrfToken) throw new Error('Unable to initialize secure session.');
  csrfToken = body.csrfToken;
  return csrfToken;
}

/**
 * Prefer the live eb_csrf cookie (non-HttpOnly). Login/logout rotate that cookie;
 * an in-memory cache alone drifts and causes CSRF failures on later POSTs.
 */
async function ensureCsrf(): Promise<string> {
  const fromCookie = readCsrfFromDocument();
  if (fromCookie) {
    csrfToken = fromCookie;
    return fromCookie;
  }
  if (csrfToken) return csrfToken;
  return fetchCsrfToken();
}

export function clearClientCsrf(): void {
  csrfToken = null;
}

export type ApiErrorBody = {
  ok?: boolean;
  error?: { code?: string; message?: string; requestId?: string };
};

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { csrf?: boolean } = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const needsCsrf = options.csrf !== false && method !== 'GET' && method !== 'HEAD';

  const run = async (allowRetry: boolean): Promise<T> => {
    const headers = new Headers(options.headers || {});
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    if (options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (needsCsrf) {
      const token = await ensureCsrf();
      headers.set('x-csrf-token', token);
    }

    const response = await fetch(path, {
      ...options,
      headers,
      credentials: 'include'
    });

    const data = (await response.json().catch(() => ({}))) as T & ApiErrorBody;
    if (
      allowRetry &&
      needsCsrf &&
      response.status === 403 &&
      /csrf/i.test(data.error?.message || '')
    ) {
      clearClientCsrf();
      await fetchCsrfToken();
      return run(false);
    }

    if (!response.ok) {
      const message = data.error?.message || `Request failed (${response.status})`;
      const error = new Error(message) as Error & { status?: number; code?: string };
      error.status = response.status;
      error.code = data.error?.code;
      throw error;
    }

    // Keep cache aligned after successful mutating calls that may rotate CSRF.
    const latest = readCsrfFromDocument();
    if (latest) csrfToken = latest;

    return data;
  };

  return run(true);
}

export type StaffSession = {
  id: string;
  email: string;
  displayName: string;
  status: string;
};
