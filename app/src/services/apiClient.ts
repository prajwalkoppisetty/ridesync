import AsyncStorage from '@react-native-async-storage/async-storage';

const SERVER_URL_KEY = 'ridesync.serverUrl';
let serverBaseUrl = 'https://ridesync-api-xq1v.onrender.com';

export async function restoreServerUrl(): Promise<string> {
  const stored = await AsyncStorage.getItem(SERVER_URL_KEY);
  if (stored) serverBaseUrl = stored;
  return serverBaseUrl;
}

export async function updateServerUrl(value: string): Promise<string> {
  const normalized = value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(normalized)) {
    throw new Error('Use a server address starting with http:// or https://.');
  }
  serverBaseUrl = normalized;
  await AsyncStorage.setItem(SERVER_URL_KEY, normalized);
  return serverBaseUrl;
}

export function getServerUrl(): string {
  return serverBaseUrl;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  let response: Response;
  try {
    response = await fetch(`${serverBaseUrl}${path}`, { ...options, headers });
  } catch {
    throw new Error(`Could not reach ${serverBaseUrl}. Check that the RideSync server is running.`);
  }

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const rawDetail: unknown = body.detail;
    const detail = typeof rawDetail === 'string'
      ? rawDetail
      : Array.isArray(rawDetail)
        ? rawDetail.map((issue: unknown) => {
          if (!issue || typeof issue !== 'object') return '';
          const entry = issue as { loc?: unknown; msg?: unknown };
          const location = Array.isArray(entry.loc)
            ? entry.loc.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number').slice(1).join('.')
            : '';
          const message = typeof entry.msg === 'string' ? entry.msg : '';
          return message ? `${location ? `${location}: ` : ''}${message}` : '';
        }).filter(Boolean).join('\n') || `Request failed (${response.status}).`
        : `Request failed (${response.status}).`;
    throw new Error(detail);
  }
  return body as T;
}

export function getWebSocketUrl(path: string): string {
  const wsBase = serverBaseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${wsBase}${path}`;
}
