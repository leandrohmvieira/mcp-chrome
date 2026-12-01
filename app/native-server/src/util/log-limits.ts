/**
 * Limits for the bridge's log files.
 *
 * The launchers (scripts/run_host.bat, scripts/run_host.sh) redirect the host's stderr into
 * `native_host_stderr_<os>_<timestamp>.log`, one new file per start, and Chrome starts the host again
 * every time the extension reconnects. Nothing ever bounded those files, so a noisy error loop or a long
 * uptime filled the disk. This module is the safety net:
 *
 * - `installStderrLimit` bounds what one running process can write to its stderr (the file it is redirected to).
 * - `pruneLogs` deletes old log files of the bridge (by age and by total size), at startup.
 *
 * stdout carries the Native Messaging protocol, so nothing in here may ever write to it.
 *
 * Environment (all optional; a `0` disables that limit):
 *   MCP_CHROME_LOG_MAX_MB          max megabytes one process may write to stderr (default 20)
 *   MCP_CHROME_LOG_RETENTION_DAYS  delete bridge log files older than this (default 14)
 *   MCP_CHROME_LOG_RETENTION_MB    max total megabytes of bridge log files in the folder (default 200)
 *   MCP_CHROME_LOG_VERBOSE         `1` turns on the verbose output that is off by default
 *   MCP_CHROME_LOG_DIR             set by the launchers: the folder holding the logs
 *   MCP_CHROME_STDERR_LOG          set by the launchers: this process's own stderr file
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const MB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_LOG_MAX_MB = 20;
export const DEFAULT_LOG_RETENTION_DAYS = 14;
export const DEFAULT_LOG_RETENTION_MB = 200;

/** Only the files the launchers create (also the legacy `macos` name). Nothing else is ever touched. */
export const LOG_FILE_PATTERN =
  /^native_host_(?:stderr|wrapper)_(?:windows|unix|macos)_\d{8}_\d{6}\.log$/;

/** How often a running process marks its stderr file as alive (see `pruneLogs`). */
const HEARTBEAT_MS = 10 * 60 * 1000;
/** A file modified more recently than this may belong to a running bridge: never pruned. */
const PROTECT_WITH_HEARTBEAT_MS = 2 * HOUR_MS;
/** Same, when the launcher did not say which file is ours, so there is no heartbeat. */
const PROTECT_WITHOUT_HEARTBEAT_MS = DAY_MS;
/** Wait before pruning so that startup is never delayed. */
const PRUNE_DELAY_MS = 3000;

export interface LogLimits {
  /** Bytes one process may write to stderr; 0 = unlimited. */
  maxProcessBytes: number;
  /** Max age of a log file in ms; 0 = no age limit. */
  maxAgeMs: number;
  /** Max total bytes of log files in the folder; 0 = no limit. */
  maxTotalBytes: number;
  /** Files modified more recently than this are never deleted. */
  protectMs: number;
}

export interface PruneResult {
  deleted: number;
  freedBytes: number;
  /** Matching files that could not be deleted (for instance still open on Windows). */
  failed: number;
}

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

function numberFromEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function readLogLimits(env: Env = process.env): LogLimits {
  return {
    maxProcessBytes: Math.floor(
      numberFromEnv(env, 'MCP_CHROME_LOG_MAX_MB', DEFAULT_LOG_MAX_MB) * MB,
    ),
    maxAgeMs:
      numberFromEnv(env, 'MCP_CHROME_LOG_RETENTION_DAYS', DEFAULT_LOG_RETENTION_DAYS) * DAY_MS,
    maxTotalBytes: Math.floor(
      numberFromEnv(env, 'MCP_CHROME_LOG_RETENTION_MB', DEFAULT_LOG_RETENTION_MB) * MB,
    ),
    protectMs: env.MCP_CHROME_STDERR_LOG ? PROTECT_WITH_HEARTBEAT_MS : PROTECT_WITHOUT_HEARTBEAT_MS,
  };
}

/** Verbose output (for example the Claude / Codex child process stderr echo) is opt-in. */
export function isVerboseLogging(env: Env = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.MCP_CHROME_LOG_VERBOSE || '').trim());
}

/** The folder the launchers log into (same rules as run_host.bat / run_host.sh). */
export function defaultLogDir(
  env: Env = process.env,
  platform: string = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(base, 'mcp-chrome-bridge', 'logs');
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Logs', 'mcp-chrome-bridge');
  const state = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(state, 'mcp-chrome-bridge', 'logs');
}

type StderrLike = { write: (...args: any[]) => boolean };

/**
 * Bounds how many bytes this process can write to `stream` (stderr). Once the budget is spent, one notice is
 * written and everything after it is dropped, so a runaway loop cannot fill the disk. Returns a function that
 * removes the limit. `maxBytes <= 0` installs nothing.
 */
export function installStderrLimit(
  maxBytes: number,
  stream: StderrLike = process.stderr,
): () => void {
  if (!(maxBytes > 0)) return () => {};
  const original = stream.write;
  let written = 0;
  let notified = false;

  stream.write = function (...args: any[]): boolean {
    const [chunk, encoding, callback] = args;
    try {
      const size =
        typeof chunk === 'string'
          ? Buffer.byteLength(
              chunk,
              typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined,
            )
          : Number(chunk && chunk.length) || 0;
      if (written + size > maxBytes) {
        if (!notified) {
          notified = true;
          original.call(
            stream,
            `[mcp-chrome-bridge] stderr limit of ${Math.round(maxBytes / MB)} MB reached: the rest of ` +
              `this process's output is dropped (raise MCP_CHROME_LOG_MAX_MB, or restart the bridge).\n`,
          );
        }
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') process.nextTick(done);
        return true;
      }
      written += size;
    } catch {
      // Never let the limiter break logging.
    }
    return original.apply(stream, args);
  };

  return () => {
    stream.write = original;
  };
}

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

interface LogFile {
  full: string;
  size: number;
  mtimeMs: number;
}

/**
 * Deletes old bridge log files in `dir`: first everything older than `maxAgeMs`, then the oldest files until the
 * total is under `maxTotalBytes`. Safe next to other running bridges (two Chrome profiles share the folder):
 *
 * - only plain files named like the launchers' logs (`LOG_FILE_PATTERN`) directly inside `dir`; links, junctions,
 *   directories and every other name are left alone, and nothing is followed out of the folder;
 * - a file modified within `protectMs` is never deleted. Running bridges refresh their file's mtime every
 *   10 minutes (`startLogMaintenance`), so an idle bridge's file is not mistaken for a dead one. This is what
 *   protects them on macOS/Linux, where an open file can be unlinked and would keep using disk space unseen;
 * - on Windows deleting a file that is open in another process fails, and that failure is skipped.
 *
 * Never throws.
 */
export async function pruneLogs(
  dir: string,
  limits: LogLimits,
  ownFile?: string,
  now: number = Date.now(),
): Promise<PruneResult> {
  const result: PruneResult = { deleted: 0, freedBytes: 0, failed: 0 };
  try {
    const files: LogFile[] = [];
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !LOG_FILE_PATTERN.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = await fs.promises.lstat(full);
        if (!st.isFile() || st.nlink > 1) continue;
        files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // vanished or unreadable: skip
      }
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);

    let total = files.reduce((sum, f) => sum + f.size, 0);
    const removable = (f: LogFile): boolean =>
      now - f.mtimeMs >= limits.protectMs && !(ownFile && samePath(f.full, ownFile));
    const remove = async (f: LogFile): Promise<void> => {
      try {
        await fs.promises.unlink(f.full);
        result.deleted++;
        result.freedBytes += f.size;
        total -= f.size;
      } catch {
        result.failed++;
      }
    };

    const survivors: LogFile[] = [];
    for (const f of files) {
      if (limits.maxAgeMs > 0 && now - f.mtimeMs > limits.maxAgeMs && removable(f)) {
        await remove(f);
      } else {
        survivors.push(f);
      }
    }
    if (limits.maxTotalBytes > 0) {
      for (const f of survivors) {
        if (total <= limits.maxTotalBytes) break;
        if (removable(f)) await remove(f);
      }
    }
  } catch {
    // folder missing or unreadable: nothing to do
  }
  return result;
}

/**
 * Called once from the entry point. Installs the stderr limit right away and schedules the rest in the
 * background, so it can neither delay nor break startup. Any failure is swallowed.
 */
export function startLogMaintenance(env: Env = process.env): void {
  try {
    const limits = readLogLimits(env);
    installStderrLimit(limits.maxProcessBytes);

    const dir = env.MCP_CHROME_LOG_DIR || defaultLogDir(env);
    const ownFile = env.MCP_CHROME_STDERR_LOG || undefined;

    const prune = setTimeout(() => {
      pruneLogs(dir, limits, ownFile).then(
        (r) => {
          if (r.deleted > 0) {
            process.stderr.write(
              `[mcp-chrome-bridge] removed ${r.deleted} old log file(s), ${Math.round(r.freedBytes / MB)} MB\n`,
            );
          }
        },
        () => {},
      );
    }, PRUNE_DELAY_MS);
    prune.unref();

    if (ownFile) {
      const beat = setInterval(() => {
        const t = new Date();
        fs.utimes(ownFile, t, t, () => {});
      }, HEARTBEAT_MS);
      beat.unref();
    }
  } catch {
    // never stop the bridge because of log housekeeping
  }
}
