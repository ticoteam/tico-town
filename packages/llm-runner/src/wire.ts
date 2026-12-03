import { redactOrgText } from "@tico-town/kernel";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function httpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Expected a valid HTTP(S) URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) URL without credentials, queries, or fragments.");
  }
  return url;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function requireSecureCredentialUrl(url: URL, allowInsecureHttp: boolean, label: string): void {
  if (url.protocol === "https:" || (url.protocol === "http:" && (LOOPBACK_HOSTS.has(url.hostname) || allowInsecureHttp))) return;
  throw new Error(`${label} requires HTTPS for credentials outside loopback. For a trusted private network, use --allow-insecure-http or TICO_TOWN_ALLOW_INSECURE_HTTP=1.`);
}

export function requestSignal(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function redactOrgData(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactOrgText(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactOrgData(entry, secrets));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactOrgText(key, secrets), redactOrgData(entry, secrets)]));
}
