import { readFileSync } from "node:fs";
import { parseTranscriptText } from "./parse-core.js";
import { agentRuns, type Row, type Run } from "./agent.js";
import type { PromptEvent, TokenStats } from "./types.js";

/** Transcripts are pruned unevenly, so tokens are reported for a fixed window. */
export const TOKEN_WINDOW_DAYS = 30;

/**
 * Anthropic list prices per million tokens. Cache writes are 1.25× input and
 * cache reads 0.1× input, except Fable 5.1 reads at a flat $0.25. This table
 * goes stale — the as-of month travels with the number so nobody mistakes it
 * for a bill.
 */
export const PRICE_AS_OF = "Jun 2026";
const PRICE: Record<string, { in: number; out: number; cw: number; cr: number }> = {
  "claude-fable-5-1": { in: 10, out: 50, cw: 12.5, cr: 0.25 },
  "claude-fable-5": { in: 10, out: 50, cw: 12.5, cr: 1 },
  "claude-opus-5": { in: 5, out: 25, cw: 6.25, cr: 0.5 },
  "claude-opus-4-8": { in: 5, out: 25, cw: 6.25, cr: 0.5 },
  "claude-opus-4-7": { in: 5, out: 25, cw: 6.25, cr: 0.5 },
  "claude-opus-4-6": { in: 5, out: 25, cw: 6.25, cr: 0.5 },
  "claude-sonnet-5": { in: 2, out: 10, cw: 2.5, cr: 0.2 },
  "claude-sonnet-4-6": { in: 3, out: 15, cw: 3.75, cr: 0.3 },
  "claude-haiku-4-5": { in: 1, out: 5, cw: 1.25, cr: 0.1 },
};
const priceFor = (model: string) => PRICE[model.replace(/-\d{8}$/, "")];

export interface TranscriptScan {
  events: PromptEvent[];
  tokens: TokenStats;
  /** Every stretch the agent kept working after a prompt of yours. */
  runs: Run[];
  /** First and last day any transcript covers — agent metrics are blank outside it. */
  coverage: { from: string; to: string } | null;
  /** The unrounded API-price estimate, so scans can be merged without rounding drift. */
  usdExact: number;
}

const SYNTHETIC_PREFIX =
  /^(<command-name>|<local-command-stdout>|<command-message>|<task-notification>|<system-reminder>|<bash-input>|<bash-stdout>|<user-prompt-submit-hook>|\[Request interrupted|Caveat: The messages below|This session is being continued from a previous)/;

function humanText(o: any): string | null {
  if (o?.type !== "user" || o.isSidechain === true || o.isMeta === true) return null;
  if (o.origin?.kind && o.origin.kind !== "human") return null;
  if (o.promptSource === "system") return null;
  const c = o.message?.content;
  let text: string;
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) text = c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
  else return null;
  text = text.trim();
  return !text || SYNTHETIC_PREFIX.test(text) ? null : text;
}

/**
 * One pass over every transcript. Transcripts are pruned by
 * `cleanupPeriodDays`, so everything here covers recent weeks only — the
 * caller must label it rather than presenting it as a yearly figure.
 */
export function scanTranscripts(files: string[], onProgress?: (done: number, total: number) => void): TranscriptScan {
  const windowStart = Date.now() - TOKEN_WINDOW_DAYS * 86_400_000;
  const events: PromptEvent[] = [];
  const tokens: TokenStats = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0,
    fromDay: "", toDay: "", toolCalls: 0, subagents: 0,
  };
  const runs: Run[] = [];
  let minTs = Infinity;
  let maxTs = 0;
  let firstTs = Infinity;
  let lastTs = 0;
  const seenUsage = new Set<string>();
  const subagentIds = new Set<string>();
  let usd = 0;
  const unpriced = new Set<string>();

  files.forEach((file, fi) => {
    onProgress?.(fi + 1, files.length);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return;
    }
    events.push(...parseTranscriptText(raw));

    const rows: Row[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(o?.timestamp);
      if (!Number.isFinite(ts)) continue;
      if (ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;

      if (o.type === "assistant" && o.message && ts >= windowStart) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
        // Records repeat across resumed sessions; count each message once.
        if (o.uuid && seenUsage.has(o.uuid)) continue;
        if (o.uuid) seenUsage.add(o.uuid);
        const u = o.message.usage;
        if (u) {
          tokens.input += u.input_tokens || 0;
          tokens.output += u.output_tokens || 0;
          tokens.cacheWrite += u.cache_creation_input_tokens || 0;
          tokens.cacheRead += u.cache_read_input_tokens || 0;
          const model = typeof o.message.model === "string" ? o.message.model : "";
          const price = model ? priceFor(model) : undefined;
          if (price) {
            usd +=
              ((u.input_tokens || 0) * price.in +
                (u.output_tokens || 0) * price.out +
                (u.cache_creation_input_tokens || 0) * price.cw +
                (u.cache_read_input_tokens || 0) * price.cr) /
              1e6;
          } else if (model && !model.startsWith("<")) unpriced.add(model);
        }
        for (const b of o.message.content ?? []) {
          if (b?.type === "tool_use") {
            tokens.toolCalls++;
            if (b.name === "Agent" || b.name === "Task") tokens.subagents++;
          }
        }
        if (o.isSidechain === true && o.sessionId) subagentIds.add(o.sessionId);
      }

      rows.push({ ts, human: o.isSidechain !== true && humanText(o) !== null });
    }

    // One transcript is one session: a prompt, then agent activity until the next prompt.
    runs.push(...agentRuns(rows));
  });

  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  if (usd > 0) {
    tokens.usd = Math.round(usd);
    tokens.usdAsOf = PRICE_AS_OF;
    if (unpriced.size) tokens.unpriced = [...unpriced];
  }
  tokens.fromDay = Number.isFinite(minTs) ? new Date(minTs).toLocaleDateString("en-CA") : "";
  tokens.toDay = maxTs ? new Date(maxTs).toLocaleDateString("en-CA") : "";

  const day = (t: number) => new Date(t).toLocaleDateString("en-CA");
  const coverage = Number.isFinite(firstTs) ? { from: day(firstTs), to: day(lastTs) } : null;
  return { events, tokens, runs, coverage, usdExact: usd };
}

/**
 * Several scans (one per Claude Code profile) as if they were one pass over
 * all their files. The only difference: a message repeated across two
 * profiles' transcripts is counted in each.
 */
export function mergeScans(scans: TranscriptScan[]): TranscriptScan | null {
  if (!scans.length) return null;
  if (scans.length === 1) return scans[0];
  const days = (pick: (t: TokenStats) => string) => scans.map((s) => pick(s.tokens)).filter(Boolean).sort();
  const sum = (pick: (t: TokenStats) => number) => scans.reduce((a, s) => a + pick(s.tokens), 0);
  const tokens: TokenStats = {
    input: sum((t) => t.input),
    output: sum((t) => t.output),
    cacheRead: sum((t) => t.cacheRead),
    cacheWrite: sum((t) => t.cacheWrite),
    total: sum((t) => t.total),
    fromDay: days((t) => t.fromDay)[0] ?? "",
    toDay: days((t) => t.toDay).at(-1) ?? "",
    toolCalls: sum((t) => t.toolCalls),
    subagents: sum((t) => t.subagents),
  };
  const usd = scans.reduce((a, s) => a + s.usdExact, 0);
  if (usd > 0) {
    tokens.usd = Math.round(usd);
    tokens.usdAsOf = PRICE_AS_OF;
    const unpriced = [...new Set(scans.flatMap((s) => s.tokens.unpriced ?? []))];
    if (unpriced.length) tokens.unpriced = unpriced;
  }
  const covs = scans.flatMap((s) => (s.coverage ? [s.coverage] : []));
  const coverage = covs.length
    ? { from: covs.map((c) => c.from).sort()[0], to: covs.map((c) => c.to).sort().at(-1)! }
    : null;
  return {
    events: scans.flatMap((s) => s.events),
    tokens,
    runs: scans.flatMap((s) => s.runs),
    coverage,
    usdExact: usd,
  };
}
