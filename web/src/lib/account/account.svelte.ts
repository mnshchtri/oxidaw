// The signed-in account (ADR-0017 §2). Accounts are optional: the app
// asks the server's `/meta` whether it offers them, and on the static
// deployment (no server) the account UI stays hidden.
//
// The access token lives in memory only. After a reload, the refresh
// cookie (HttpOnly, so this code never sees it) buys a new one. Each
// refresh uses up the cookie it sends, so refreshes are serialized: within
// a tab by sharing one promise, and across tabs with a Web Lock. Without
// the lock, two tabs refreshing at once would send the same cookie, which
// the server treats as theft and answers by signing both out.

import { API_BASE, ApiClient, ApiError, problemFrom } from '../api/client';

export interface User {
  id: string;
  email: string;
}

interface Session {
  accessToken: string;
  expiresIn: number;
  user: User;
}

/** Marks the cookie endpoints' requests as coming from this app. */
const REQUEST_HEADER = { 'X-Oxidaw-Request': '1' };
const REFRESH_LOCK = 'oxidaw-refresh';

type LockRequest = (name: string, callback: () => Promise<unknown>) => Promise<unknown>;

export class Account {
  /** Whether the server offers accounts; null until `/meta` answers. */
  available = $state<boolean | null>(null);
  /** Whether accounts keep imported audio too, not just documents. */
  audio = $state(false);
  /** Whether the server renders exports itself (ADR-0018 §6). */
  exports = $state(false);
  user = $state<User | null>(null);

  #token: string | null = null;
  #refreshing: Promise<string | null> | null = null;
  readonly #fetch: typeof fetch;
  readonly #lock: LockRequest;
  readonly api: ApiClient;

  constructor(
    fetchImpl: typeof fetch = (...args) => fetch(...args),
    lock: LockRequest | null = defaultLock(),
  ) {
    this.#fetch = fetchImpl;
    // Without Web Locks (old browsers, tests) the in-tab promise still
    // serializes this tab's refreshes.
    this.#lock = lock ?? ((_name, callback) => callback());
    this.api = new ApiClient(
      { token: () => this.#token, refresh: () => this.refresh() },
      this.#fetch,
    );
  }

  /** Asks the server whether accounts exist, then resumes a session. */
  async init(): Promise<void> {
    this.available = await this.#probe();
    if (this.available) await this.refresh();
  }

  async #probe(): Promise<boolean> {
    try {
      const response = await this.#fetch(`${API_BASE}/meta`);
      // A static host answers with the app's HTML, or a 404.
      if (!response.ok || !response.headers.get('content-type')?.includes('json')) return false;
      const meta = (await response.json()) as {
        accounts?: unknown;
        audio?: unknown;
        exports?: unknown;
      };
      this.audio = meta.audio === true;
      this.exports = meta.exports === true;
      return meta.accounts === true;
    } catch {
      return false;
    }
  }

  register(email: string, password: string): Promise<void> {
    return this.#signIn('register', email, password);
  }

  login(email: string, password: string): Promise<void> {
    return this.#signIn('login', email, password);
  }

  async #signIn(endpoint: 'register' | 'login', email: string, password: string): Promise<void> {
    const response = await this.#fetch(`${API_BASE}/auth/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      credentials: 'same-origin',
    });
    if (!response.ok) throw await problemFrom(response);
    this.#accept((await response.json()) as Session);
  }

  /**
   * A new access token from the refresh cookie, or null (and signed out)
   * when there is no valid cookie. Concurrent callers share one request.
   */
  refresh(): Promise<string | null> {
    this.#refreshing ??= this.#lock(REFRESH_LOCK, () => this.#refreshNow()).finally(() => {
      this.#refreshing = null;
    }) as Promise<string | null>;
    return this.#refreshing;
  }

  async #refreshNow(): Promise<string | null> {
    let response: Response;
    try {
      response = await this.#fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: REQUEST_HEADER,
        credentials: 'same-origin',
      });
    } catch {
      // Offline: keep whoever is signed in; the next call tries again.
      return null;
    }
    if (!response.ok) {
      this.#clear();
      return null;
    }
    const session = (await response.json()) as Session;
    this.#accept(session);
    return session.accessToken;
  }

  async logout(): Promise<void> {
    try {
      const response = await this.#fetch(`${API_BASE}/auth/logout`, {
        method: 'POST',
        headers: REQUEST_HEADER,
        credentials: 'same-origin',
      });
      if (!response.ok && response.status !== 401) throw await problemFrom(response);
    } finally {
      // Signed out here even if the server couldn't be told; the cookie
      // then expires on its own.
      this.#clear();
    }
  }

  #accept(session: Session): void {
    this.#token = session.accessToken;
    this.user = session.user;
  }

  #clear(): void {
    this.#token = null;
    this.user = null;
  }
}

function defaultLock(): LockRequest | null {
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return null;
  return (name, callback) => navigator.locks.request(name, callback);
}

/** A message for a failed sign-in or sign-up. */
export function accountErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'Too many attempts. Wait a minute and try again.';
    if (error.detail) return capitalize(error.detail) + '.';
    return error.title;
  }
  return "Couldn't reach the server. Check your connection and try again.";
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const account = new Account();
