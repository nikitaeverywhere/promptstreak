import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/**
 * Every Claude Code config directory that exists on this machine.
 *
 * Claude Code resolves its config dir from `CLAUDE_CONFIG_DIR`, falling back to
 * `~/.claude` (and `$XDG_CONFIG_HOME/claude` on some setups). We merge all of
 * them rather than picking the first, so a relocated dir never silently hides
 * history. Second profiles (`CLAUDE_CONFIG_DIR=~/.claude-work claude`) live in
 * sibling `~/.claude-*` dirs; those count when they hold Claude Code data.
 */
export function configDirs(): string[] {
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR,
    join(homedir(), ".claude"),
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "claude") : undefined,
    process.env.USERPROFILE ? join(process.env.USERPROFILE, ".claude") : undefined,
    ...profileDirs(homedir()),
  ].filter((p): p is string => Boolean(p));

  return [...new Set(candidates.map((p) => resolve(p)))].filter((p) => existsSync(p));
}

/** `~/.claude-<name>` / `~/.claude.<name>` dirs that look like Claude Code profiles. */
function profileDirs(home: string): string[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\.claude[-_.]./.test(n))
    .map((n) => join(home, n))
    .filter((d) => {
      try {
        return (
          statSync(d).isDirectory() &&
          (existsSync(join(d, "history.jsonl")) || existsSync(join(d, "projects")))
        );
      } catch {
        return false;
      }
    })
    .sort();
}

/** One Claude Code profile: `null` is the default (`~/.claude`), else its name. */
export interface Profile {
  profile: string | null;
  dirs: string[];
}

/**
 * Profile name of a config dir, from its basename: `.claude-work`, `.claude.work`
 * and `.claude_work` are "work"; `.claude` / `claude` (`~/.claude`,
 * `$XDG_CONFIG_HOME/claude`) are the default; any other dir (a custom
 * `CLAUDE_CONFIG_DIR` such as `/data/cc`) is named after itself.
 */
export function profileName(dir: string): string | null {
  const base = basename(dir) || dir;
  if (base === ".claude" || base === "claude") return null;
  const m = /^\.claude[-_.](.+)$/.exec(base);
  return m ? m[1] : base;
}

/** Group config dirs by profile name: the default first, then the rest by name. */
export function groupProfiles(dirs: string[]): Profile[] {
  const groups = new Map<string | null, string[]>();
  for (const d of dirs) {
    const name = profileName(d);
    groups.set(name, [...(groups.get(name) ?? []), d]);
  }
  return [...groups.entries()]
    .map(([profile, ds]) => ({ profile, dirs: ds }))
    .sort((a, b) => (a.profile === null ? -1 : b.profile === null ? 1 : a.profile.localeCompare(b.profile)));
}

/** Every Claude Code profile on this machine, with the config dirs it spans. */
export const configProfiles = (): Profile[] => groupProfiles(configDirs());

/** `history.jsonl` files across the given config dirs. This is the long-memory source. */
export function historyFiles(dirs: string[] = configDirs()): string[] {
  return dirs
    .map((d) => join(d, "history.jsonl"))
    .filter((p) => existsSync(p));
}

/** `projects/` roots holding session transcripts. Pruned by `cleanupPeriodDays`. */
export function projectRoots(dirs: string[] = configDirs()): string[] {
  return dirs
    .map((d) => join(d, "projects"))
    .filter((p) => existsSync(p));
}
