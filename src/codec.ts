import type { Metrics } from "./types.js";

/**
 * Metrics <-> URL payload.
 *
 * The CLI encodes in Node and the browser decodes, so both paths live here and
 * are covered by the same round-trip test. A mismatch would silently break
 * every shared link, which is why there is exactly one implementation.
 *
 * The payload rides in the URL *fragment*, so it never reaches the server.
 */

const RAW = "0";
const GZIP = "1";

const toBase64Url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === "function" ? btoa(bin) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const fromBase64Url = (s: string): Uint8Array => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
};

async function gzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "function") {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    void writer.write(bytes as unknown as BufferSource);
    void writer.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  }
  try {
    const { gzipSync } = await import("node:zlib");
    return new Uint8Array(gzipSync(bytes));
  } catch {
    return null;
  }
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "function") {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    void writer.write(bytes as unknown as BufferSource);
    void writer.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  const { gunzipSync } = await import("node:zlib");
  return new Uint8Array(gunzipSync(bytes));
}

/** What actually travels. Day arrays stay dense; gzip handles the zeros. */
export interface Payload {
  v: 1;
  from: string;
  to: string;
  series: Metrics["series"];
  aux: Metrics["aux"];
  stats: Metrics["stats"];
  quotes?: Metrics["quotes"];
  /** Transcript coverage, [from, to]. */
  cov?: [string, string];
  label?: string;
  /** Written by the page rather than the CLI; its quotes may carry local edits. */
  e?: 1;
}

export function toPayload(m: Metrics, label?: string, fromPage = false): Payload {
  return { v: 1, from: m.from, to: m.to, series: m.series, aux: m.aux, stats: m.stats, ...(m.quotes?.length ? { quotes: m.quotes } : {}), ...(m.coverage ? { cov: [m.coverage.from, m.coverage.to] as [string, string] } : {}), ...(label ? { label } : {}), ...(fromPage ? { e: 1 as const } : {}) };
}

export async function encode(m: Metrics, label?: string, fromPage = false): Promise<string> {
  const json = JSON.stringify(toPayload(m, label, fromPage));
  const bytes = new TextEncoder().encode(json);
  const zipped = await gzip(bytes);
  return zipped && zipped.length < bytes.length
    ? GZIP + toBase64Url(zipped)
    : RAW + toBase64Url(bytes);
}

export async function decode(payload: string): Promise<Payload> {
  const tag = payload[0];
  const body = fromBase64Url(payload.slice(1));
  const bytes = tag === GZIP ? await gunzip(body) : body;
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (parsed?.v !== 1) throw new Error(`Unsupported payload version: ${parsed?.v}`);
  return parsed as Payload;
}

/**
 * Several snapshots in one link — one per Claude Code profile on a machine.
 * Each part is a plain `encode()` result; `~` is outside base64url and is not
 * a tag, so it splits them unambiguously. One part encodes exactly like
 * `encode()`, so a single-profile link is unchanged.
 */
const PART_SEP = "~";

export async function encodeMany(parts: Array<{ metrics: Metrics; label?: string }>): Promise<string> {
  const encoded = await Promise.all(parts.map((p) => encode(p.metrics, p.label)));
  return encoded.join(PART_SEP);
}

export async function decodeMany(fragment: string): Promise<Payload[]> {
  return Promise.all(fragment.split(PART_SEP).filter(Boolean).map((p) => decode(p)));
}
