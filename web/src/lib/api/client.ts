// The oxidaw-server API client (ADR-0017 §6). Same origin: in production
// the server serves this app, and in development Vite proxies `/api`.
// Calls carry the in-memory access token as a Bearer header; a 401 gets
// one refresh and one retry. Errors arrive as RFC 9457 problem details.

export const API_BASE = '/api/v1';

/** A failed API call, from its problem details when the server sent them. */
export class ApiError extends Error {
  readonly status: number;
  readonly title: string;
  readonly detail: string | null;
  /** The response's `ETag`: on a 412, the revision the server has. */
  readonly etag: string | null;

  constructor(status: number, title: string, detail: string | null, etag: string | null = null) {
    super(detail ?? title);
    this.name = 'ApiError';
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.etag = etag;
  }
}

/** Reads a failed response's problem details, or makes do without them. */
export async function problemFrom(response: Response): Promise<ApiError> {
  let title = response.statusText || `HTTP ${response.status}`;
  let detail: string | null = null;
  if (response.headers.get('content-type')?.includes('json')) {
    try {
      const body = (await response.json()) as { title?: unknown; detail?: unknown };
      if (typeof body.title === 'string') title = body.title;
      if (typeof body.detail === 'string') detail = body.detail;
    } catch {
      // A broken body still leaves the status to go on.
    }
  }
  return new ApiError(response.status, title, detail, response.headers.get('etag'));
}

/** Where the client gets its access token, and a new one after a 401. */
export interface TokenSource {
  token(): string | null;
  /** A fresh token, or null when the session is gone. */
  refresh(): Promise<string | null>;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export class ApiClient {
  readonly #tokens: TokenSource;
  readonly #fetch: typeof fetch;

  constructor(tokens: TokenSource, fetchImpl: typeof fetch = (...args) => fetch(...args)) {
    this.#tokens = tokens;
    this.#fetch = fetchImpl;
  }

  /** An authenticated call: JSON in and out, `undefined` for a 204. */
  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    return (await this.exchange<T>(method, path, options)).body;
  }

  /** Like `request`, with the response's `ETag`. */
  async exchange<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<{ body: T; etag: string | null }> {
    let response = await this.#send(method, path, options, this.#tokens.token());
    if (response.status === 401) {
      const token = await this.#tokens.refresh();
      if (token !== null) response = await this.#send(method, path, options, token);
    }
    if (!response.ok) throw await problemFrom(response);
    const etag = response.headers.get('etag');
    if (response.status === 204) return { body: undefined as T, etag };
    return { body: (await response.json()) as T, etag };
  }

  #send(
    method: string,
    path: string,
    { body, headers = {} }: RequestOptions,
    token: string | null,
  ): Promise<Response> {
    const all: Record<string, string> = { ...headers };
    if (token !== null) all['Authorization'] = `Bearer ${token}`;
    if (body !== undefined) all['Content-Type'] = 'application/json';
    return this.#fetch(`${API_BASE}${path}`, {
      method,
      headers: all,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  }
}
