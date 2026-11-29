#!/usr/bin/env node
import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { configProfiles, historyFiles, projectRoots } from "./paths.js";
import { findJsonl, merge, parseHistory, parsePath } from "./parse.js";
import { mergeScans, scanTranscripts, type TranscriptScan } from "./transcripts.js";
import { computeMetrics } from "./metrics.js";
import { encodeMany } from "./codec.js";
import { METRIC_LABELS, renderGrid, renderLegend, renderQuotes, renderStats } from "./render.js";
import { curateQuotes } from "./curate.js";
import type { MetricKey, Metrics, PromptEvent } from "./types.js";

const WEB_URL = process.env.PROMPTSTREAK_URL ?? "https://promptstreak.pages.dev";

const HELP = `
promptstreak — your Claude Code prompting habits as a contribution graph

  npx promptstreak                       find your history, print the graph, open the page
  npx promptstreak <file|dir> [...]      merge extra sources (another machine, a backup)
  npx promptstreak --metric leash        pick which metric fills the grid
  npx promptstreak --print-url           print the share URL instead of opening it
  npx promptstreak --no-open             just the terminal output
  npx promptstreak --json                raw metrics as JSON
  npx promptstreak --local               skip transcripts, use history.jsonl only
  npx promptstreak --no-quotes           don't include quotable lines in the link
  npx promptstreak --curate              ask Claude Code to pick the funniest quotes

Several Claude Code profiles (~/.claude, ~/.claude-work, …) each get their own
chip on the page, e.g. "my-laptop" and "my-laptop (work)".

Metrics: ${Object.keys(METRIC_LABELS).join(", ")}

Everything runs on your machine. Prompt text never leaves it — the share link
carries only daily counts, and it rides in the URL fragment, so even the page
host never receives it.

Another machine?
  ssh box 'cat ~/.claude/history.jsonl' > box.jsonl && npx promptstreak box.jsonl
`;

const tty = process.stderr.isTTY;
const status = (msg: string) => {
  if (tty) process.stderr.write(`\r\x1b[2K${msg}`);
};
const statusDone = () => {
  if (tty) process.stderr.write("\r\x1b[2K");
};

function openUrl(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawn(cmd, [url], { detached: true, stdio: "ignore", shell: process.platform === "win32" }).unref();
  } catch {
    console.log(`\nOpen this yourself:\n${url}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }

  const flag = (name: string) => argv.includes(name);
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const extra = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--metric");

  const metric = (value("--metric") ?? "prompts") as MetricKey;
  if (!(metric in METRIC_LABELS)) {
    console.error(`Unknown metric "${metric}". Try one of: ${Object.keys(METRIC_LABELS).join(", ")}`);
    process.exitCode = 1;
    return;
  }

  // One part per Claude Code profile (~/.claude, ~/.claude-work, …): each
  // becomes its own snapshot on the page, while the terminal shows them all.
  interface Part {
    profile: string | null;
    history: PromptEvent[][];
    scan: TranscriptScan | null;
    extra: PromptEvent[][];
  }
  const profiles = configProfiles();
  const history = historyFiles(profiles.flatMap((p) => p.dirs));
  status("Reading your prompt history…");
  const parts: Part[] = profiles.map((p) => ({
    profile: p.profile,
    history: historyFiles(p.dirs).map(parseHistory),
    scan: null,
    extra: [],
  }));

  // Transcripts carry the two things history cannot: real token usage, and
  // agent activity that proves a long gap was work rather than you sleeping.
  if (!flag("--local")) {
    const files = profiles.map((p) => projectRoots(p.dirs).flatMap(findJsonl));
    const total = files.reduce((a, f) => a + f.length, 0);
    let offset = 0;
    files.forEach((list, i) => {
      if (!list.length) return;
      parts[i].scan = scanTranscripts(list, (done) => {
        const at = offset + done;
        if (at % 25 === 0 || at === total) status(`Scanning transcripts… ${at}/${total}`);
      });
      offset += list.length;
    });
  }
  // Extra sources (another machine, a backup) join the default profile.
  if (extra.length) {
    let target = parts.find((p) => p.profile === null) ?? parts[0];
    if (!target) parts.push((target = { profile: null, history: [], scan: null, extra: [] }));
    for (const p of extra) {
      const events = parsePath(p);
      if (!events.length) console.error(`Nothing readable in ${p}`);
      target.extra.push(events);
    }
  }

  status("Counting…");
  const sourcesOf = (p: Part) => [...p.history, ...(p.scan ? [p.scan.events] : []), ...p.extra];
  const events = merge(
    ...parts.flatMap((p) => p.history),
    ...parts.flatMap((p) => (p.scan ? [p.scan.events] : [])),
    ...parts.flatMap((p) => p.extra),
  );
  statusDone();
  if (!events.length) {
    console.error(
      history.length
        ? "Found your Claude Code config, but no prompts in it yet."
        : "No Claude Code history found. Looked in $CLAUDE_CONFIG_DIR, ~/.claude and ~/.claude-*.",
    );
    process.exitCode = 1;
    return;
  }

  // "Nikitas-MacBook-Pro", not "Nikitas-MacBook-Pro.local".
  const machine = hostname().replace(/\.local$/, "");
  const metricsOf = (evts: PromptEvent[], label: string, scan: TranscriptScan | null): Metrics =>
    computeMetrics(evts, {
      machines: [label],
      noQuotes: flag("--no-quotes"),
      ...(scan ? { tokens: scan.tokens } : {}),
      ...(scan?.coverage ? { agent: { runs: scan.runs, coverage: scan.coverage } } : {}),
    });

  // The combined view, exactly as a single profile would be counted.
  const metrics = metricsOf(events, machine, mergeScans(parts.flatMap((p) => (p.scan ? [p.scan] : []))));

  // Profiles with no prompts get no chip.
  const counted = parts
    .map((p) => ({ part: p, events: merge(...sourcesOf(p)) }))
    .filter((x) => x.events.length);
  // A lone profile is the whole machine: same link as before profiles existed.
  const shares: Array<{ metrics: Metrics; label: string; events: PromptEvent[] }> =
    counted.length > 1
      ? counted.map(({ part, events: evts }) => {
          const label = part.profile === null ? machine : `${machine} (${part.profile})`;
          return { metrics: metricsOf(evts, label, part.scan), label, events: evts };
        })
      : [{ metrics, label: machine, events }];

  if (flag("--curate") && metrics.quotes?.length) {
    status("Asking Claude Code to pick the best lines…");
    let failed = false;
    const curate = async (m: Metrics, evts: PromptEvent[]) => {
      if (!m.quotes?.length) return;
      const curated = await curateQuotes(evts, m.quotes);
      if (curated) m.quotes = curated;
      else failed = true;
    };
    await curate(metrics, events);
    // Each profile's link carries its own best lines.
    if (!failed && !flag("--json") && shares[0].metrics !== metrics) for (const sh of shares) await curate(sh.metrics, sh.events);
    statusDone();
    if (failed) console.error("Could not curate (is `claude` on your PATH?). Keeping the ranked picks.");
  }

  if (flag("--json")) {
    console.log(JSON.stringify(metrics, null, 2));
    return;
  }

  console.log(`\n${renderStats(metrics)}\n`);
  if (metrics.coverage) {
    const kept = Math.round((Date.parse(metrics.coverage.to) - Date.parse(metrics.coverage.from)) / 86_400_000) + 1;
    if (kept < 300)
      console.log(
        `\x1b[2mAutonomy and the unattended run come from session transcripts, which cover ${kept} days here.\n` +
          `Claude Code prunes them after cleanupPeriodDays — set it to 3650 in ~/.claude/settings.json to keep a full year.\x1b[0m\n`,
      );
  }
  console.log(renderGrid(metrics, metric));
  console.log(`\n${renderLegend(metric)}\n`);
  const q = renderQuotes(metrics);
  if (q) console.log(`${q}\n`);

  // One part encodes exactly like encode(): a single-profile link is unchanged.
  const url = `${WEB_URL}/#${await encodeMany(shares.map(({ metrics: m, label }) => ({ metrics: m, label })))}`;
  if (flag("--print-url")) {
    console.log(url);
    return;
  }
  if (flag("--no-open")) return;

  console.log("Opening the shareable version…\n");
  openUrl(url);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
