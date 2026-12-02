/**
 * Small, DOM-free pieces of the live-server clients: which server URLs are allowed, when a typed
 * owner token must be dropped, session stamps that make late responses harmless, and a single
 * connection slot that can't leak pollers. Kept apart from the views so they're unit-tested.
 */

export class LiveError extends Error {}

/** The server answered with an error status: the request arrived and was refused. */
export class HttpError extends LiveError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Parses a live server URL. Anything that isn't on this machine must be https, so a bearer token
 * never crosses the network in the clear; plain http is only for localhost / 127.0.0.1 / [::1].
 */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new LiveError("Enter a full server URL, e.g. http://localhost:8787");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new LiveError("Server URL must be http or https.");
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) throw new LiveError("Use https:// for a remote server (plain http is only allowed for localhost).");
  if (url.username || url.password) throw new LiveError("Leave the user name and password out of the server URL.");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** The origin a raw server field points at, or null when it doesn't parse. */
export function originOf(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Remembers which server origin a typed owner token belongs to. Changing the server field to
 * another origin forgets the token, so a token can never be sent somewhere it wasn't typed for.
 */
export class OwnerTokenBinding {
  private origin: string | null = null;

  /** Call when the token field changes; binds the token to the server field's current origin. */
  tokenTyped(token: string, serverRaw: string): void {
    this.origin = token.trim() ? originOf(serverRaw) : null;
  }

  /** Call when the server field changes. True means: clear the token field now. */
  serverChanged(token: string, serverRaw: string): boolean {
    if (!token.trim()) {
      this.origin = null;
      return false;
    }
    const next = originOf(serverRaw);
    // A token typed before any valid server was entered hasn't gone anywhere yet: bind it now.
    if (this.origin === null) {
      this.origin = next;
      return false;
    }
    if (next === this.origin) return false;
    this.origin = null;
    return true;
  }

  /** The value the server field should take when Live Token mode opens (God View may suggest one). */
  static serverOnOpen(current: string, suggested: string | null, token: string): string {
    // Never swap the server out from under a token the owner already typed.
    if (token.trim() || !suggested) return current;
    return suggested;
  }

  reset(): void {
    this.origin = null;
  }
}

/**
 * Stamps each live connection. Every async callback captures the stamp it started under and drops
 * its result if the session has moved on (Disconnect, reconnect, switching mode), and `end()`
 * aborts all in-flight requests at once.
 */
export class SessionGuard {
  private seq = 0;
  private ctrl: AbortController | null = null;

  /** Starts a new session (ending any previous one) and returns its stamp. */
  begin(): number {
    this.ctrl?.abort();
    this.ctrl = new AbortController();
    return ++this.seq;
  }

  /** Ends the current session: aborts its requests and invalidates its stamp. */
  end(): void {
    this.ctrl?.abort();
    this.ctrl = null;
    this.seq++;
  }

  get id(): number {
    return this.seq;
  }

  get active(): boolean {
    return this.ctrl !== null;
  }

  /** Abort signal of the current session (an already-aborted one when no session is live). */
  get signal(): AbortSignal {
    if (this.ctrl) return this.ctrl.signal;
    const dead = new AbortController();
    dead.abort();
    return dead.signal;
  }

  isCurrent(stamp: number): boolean {
    return this.ctrl !== null && stamp === this.seq;
  }

  /** Runs `work` under the current session; resolves `{ stale: true }` if the session changed meanwhile. */
  async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<{ stale: false; value: T } | { stale: true }> {
    const stamp = this.seq;
    if (!this.isCurrent(stamp)) return { stale: true };
    try {
      const value = await work(this.signal);
      return this.isCurrent(stamp) ? { stale: false, value } : { stale: true };
    } catch (err) {
      if (!this.isCurrent(stamp)) return { stale: true };
      throw err;
    }
  }
}

export interface Stoppable {
  stop(): void;
}

/**
 * One live connection at a time. A connect while another is in flight is ignored; a disconnect
 * during a connect stops the pending client when it lands, so no poller is ever orphaned.
 */
export class LiveSlot<T extends Stoppable> {
  private gen = 0;
  active: T | null = null;
  pending: T | null = null;

  get connecting(): boolean {
    return this.pending !== null;
  }

  /** True while `client` is the one on screen (or the one connecting). */
  owns(client: T): boolean {
    return client === this.active || client === this.pending;
  }

  /**
   * Makes and starts a client. Resolves it once live, or null if this call was ignored (already
   * connecting) or superseded (disconnect / another connect). Rejects if `start` fails.
   */
  async connect(make: () => T, start: (client: T) => Promise<void>): Promise<T | null> {
    if (this.pending) return null;
    const gen = ++this.gen;
    const client = make();
    this.pending = client;
    try {
      await start(client);
    } catch (err) {
      if (this.pending === client) this.pending = null;
      client.stop();
      if (gen !== this.gen) return null;
      throw err;
    }
    if (gen !== this.gen || this.pending !== client) {
      client.stop();
      return null;
    }
    this.pending = null;
    if (this.active && this.active !== client) this.active.stop();
    this.active = client;
    return client;
  }

  disconnect(): void {
    this.gen++;
    this.pending?.stop();
    this.active?.stop();
    this.pending = null;
    this.active = null;
  }
}
