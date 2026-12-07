const CACHE_PREFIX = 'qp_offline_cache:';
const SENSITIVE_PREFIXES = ['/api/auth', '/api/connections', '/api/system', '/api/settings', '/api/ai', '/api/brain'];

// Session Bearer token lives strictly in JavaScript memory (never written to localStorage/sessionStorage).
let memoryAuthToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function setAuthToken(token: string | null) {
  memoryAuthToken = token && token.trim() ? token.trim() : null;
}

export function getAuthToken(): string | null {
  return memoryAuthToken;
}

export function clearAuthToken() {
  memoryAuthToken = null;
}

export function setUnauthorizedHandler(handler: (() => void) | null) {
  onUnauthorizedCallback = handler;
}

export function clearOfflineCache() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore storage access errors
  }
}

function isSensitiveUrl(url: string): boolean {
  return SENSITIVE_PREFIXES.some((prefix) => url.startsWith(prefix));
}

export async function apiFetch<T = any>(
  url: string,
  options?: RequestInit & { cacheKey?: string; skipAuthCallback?: boolean }
): Promise<T> {
  const method = (options?.method || 'GET').toUpperCase();
  const allowCache = method === 'GET' && !isSensitiveUrl(url);
  const cacheKey = allowCache ? options?.cacheKey || `${CACHE_PREFIX}${url}` : null;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options?.headers as Record<string, string>) || {}),
  };
  if (memoryAuthToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${memoryAuthToken}`;
  }

  let httpError = false;
  try {
    const res = await fetch(url, {
      ...options,
      headers,
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!res.ok) {
      httpError = true;
      if (res.status === 401 && !options?.skipAuthCallback && !url.startsWith('/api/auth/')) {
        memoryAuthToken = null;
        onUnauthorizedCallback?.();
      }
      throw new ApiError(data.error || `Request failed (${res.status})`, res.status);
    }
    if (cacheKey) {
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ data, cachedAt: new Date().toISOString() }));
      } catch {
        // Ignore storage quota issues
      }
    }
    return data as T;
  } catch (err) {
    // Only fall back to offline cache on genuine network failures, never on HTTP 4xx/5xx (especially 401/403)
    if (!httpError && cacheKey && memoryAuthToken) {
      try {
        const raw = localStorage.getItem(cacheKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          return { ...parsed.data, _fromOfflineCache: true, _cachedAt: parsed.cachedAt } as T;
        }
      } catch {
        // Ignore corrupt cache
      }
    }
    throw err;
  }
}
