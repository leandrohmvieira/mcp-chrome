import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import {
  LOG_FILE_PATTERN,
  LogLimits,
  defaultLogDir,
  installStderrLimit,
  isVerboseLogging,
  pruneLogs,
  readLogLimits,
} from './log-limits';

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-log-limits-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A fake log file of `size` bytes, last modified `ageMs` before NOW. */
function makeFile(dir: string, name: string, size: number, ageMs: number): string {
  const full = path.join(dir, name);
  fs.writeFileSync(full, Buffer.alloc(size, 0x61));
  const t = new Date(NOW - ageMs);
  fs.utimesSync(full, t, t);
  return full;
}

const limits = (over: Partial<LogLimits> = {}): LogLimits => ({
  maxProcessBytes: 20 * MB,
  maxAgeMs: 14 * DAY,
  maxTotalBytes: 200 * MB,
  protectMs: 2 * HOUR,
  ...over,
});

describe('readLogLimits', () => {
  it('uses the documented defaults', () => {
    expect(readLogLimits({})).toEqual({
      maxProcessBytes: 20 * MB,
      maxAgeMs: 14 * DAY,
      maxTotalBytes: 200 * MB,
      protectMs: DAY,
    });
  });

  it('protects recent files for less time once the launcher names the own file (heartbeat)', () => {
    expect(readLogLimits({ MCP_CHROME_STDERR_LOG: 'x' }).protectMs).toBe(2 * HOUR);
  });

  it('reads overrides, accepts 0 (off) and ignores garbage', () => {
    const l = readLogLimits({
      MCP_CHROME_LOG_MAX_MB: '1.5',
      MCP_CHROME_LOG_RETENTION_DAYS: '0',
      MCP_CHROME_LOG_RETENTION_MB: 'abc',
    });
    expect(l.maxProcessBytes).toBe(1.5 * MB);
    expect(l.maxAgeMs).toBe(0);
    expect(l.maxTotalBytes).toBe(200 * MB);
    expect(readLogLimits({ MCP_CHROME_LOG_MAX_MB: '-3' }).maxProcessBytes).toBe(20 * MB);
  });
});

describe('isVerboseLogging', () => {
  it('is off by default and on for 1/true', () => {
    expect(isVerboseLogging({})).toBe(false);
    expect(isVerboseLogging({ MCP_CHROME_LOG_VERBOSE: '0' })).toBe(false);
    expect(isVerboseLogging({ MCP_CHROME_LOG_VERBOSE: '1' })).toBe(true);
    expect(isVerboseLogging({ MCP_CHROME_LOG_VERBOSE: 'TRUE' })).toBe(true);
  });
});

describe('defaultLogDir', () => {
  it('matches the launchers', () => {
    expect(defaultLogDir({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'H')).toBe(
      path.join('C:\\L', 'mcp-chrome-bridge', 'logs'),
    );
    expect(defaultLogDir({}, 'darwin', '/h')).toBe(
      path.join('/h', 'Library', 'Logs', 'mcp-chrome-bridge'),
    );
    expect(defaultLogDir({ XDG_STATE_HOME: '/s' }, 'linux', '/h')).toBe(
      path.join('/s', 'mcp-chrome-bridge', 'logs'),
    );
    expect(defaultLogDir({}, 'linux', '/h')).toBe(
      path.join('/h', '.local', 'state', 'mcp-chrome-bridge', 'logs'),
    );
  });
});

describe('LOG_FILE_PATTERN', () => {
  it('matches only the launchers file names', () => {
    for (const ok of [
      'native_host_stderr_windows_20261201_062855.log',
      'native_host_wrapper_windows_20261201_062855.log',
      'native_host_stderr_unix_20261201_062855.log',
      'native_host_wrapper_macos_20261201_062855.log',
    ]) {
      expect(LOG_FILE_PATTERN.test(ok)).toBe(true);
    }
    for (const no of [
      'native_host_stderr_windows_20261201_062855.log.bak',
      'xnative_host_stderr_windows_20261201_062855.log',
      'native_host_stderr_windows_2026.log',
      'notes.txt',
      '..',
    ]) {
      expect(LOG_FILE_PATTERN.test(no)).toBe(false);
    }
  });
});

/** A stand-in for process.stderr that records what reached the "file". */
function fakeStream() {
  const out: string[] = [];
  return {
    out,
    bytes: () => out.reduce((n, s) => n + Buffer.byteLength(s), 0),
    write(chunk: any, _enc?: any, cb?: any): boolean {
      out.push(String(chunk));
      const done = typeof _enc === 'function' ? _enc : cb;
      if (typeof done === 'function') done();
      return true;
    },
  };
}

describe('installStderrLimit', () => {
  it('passes output through under the limit and drops the rest, with one notice', () => {
    const s = fakeStream();
    installStderrLimit(100, s);
    s.write('a'.repeat(60) + '\n');
    s.write('b'.repeat(30) + '\n'); // 61 + 31 = 92 bytes: still fits
    expect(s.out).toHaveLength(2);
    for (let i = 0; i < 1000; i++) s.write('c'.repeat(50) + '\n');
    expect(s.out).toHaveLength(3); // the two writes + the notice
    expect(s.out[2]).toMatch(/stderr limit of .* reached/);
    // the notice is the only thing past the budget
    expect(s.bytes()).toBeLessThan(100 + 300);
    expect(s.out.some((x) => x.startsWith('c'))).toBe(false);
  });

  it('counts bytes, not characters', () => {
    const s = fakeStream();
    installStderrLimit(10, s);
    s.write('é'.repeat(8)); // 16 bytes
    expect(s.out[0]).toMatch(/limit/);
  });

  it('still calls write callbacks of dropped chunks and reports success', async () => {
    const s = fakeStream();
    installStderrLimit(5, s);
    const calls: string[] = [];
    expect(s.write('x'.repeat(50), () => calls.push('cb2'))).toBe(true);
    expect(s.write('x'.repeat(50), 'utf8', () => calls.push('cb3'))).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(calls).toEqual(['cb2', 'cb3']);
  });

  it('handles Buffers and can be restored', () => {
    const s = fakeStream();
    const original = s.write;
    const restore = installStderrLimit(10, s);
    s.write(Buffer.alloc(20, 0x61));
    expect(s.out[0]).toMatch(/limit/);
    restore();
    expect(s.write).toBe(original);
  });

  it('0 means unlimited', () => {
    const s = fakeStream();
    const original = s.write;
    installStderrLimit(0, s);
    expect(s.write).toBe(original);
  });
});

describe('pruneLogs', () => {
  const stderrName = (n: number) =>
    `native_host_stderr_windows_20261201_0000${String(n).padStart(2, '0')}.log`;

  it('deletes files older than the age limit and keeps younger ones', async () => {
    const old = makeFile(root, stderrName(1), 10, 15 * DAY);
    const young = makeFile(root, stderrName(2), 10, 13 * DAY);
    const r = await pruneLogs(root, limits(), undefined, NOW);
    expect(r.deleted).toBe(1);
    expect(r.freedBytes).toBe(10);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
  });

  it('deletes the oldest files first until the total is under the size limit', async () => {
    const a = makeFile(root, stderrName(1), 4 * MB, 5 * DAY);
    const b = makeFile(root, stderrName(2), 4 * MB, 4 * DAY);
    const c = makeFile(root, stderrName(3), 4 * MB, 3 * DAY);
    const r = await pruneLogs(root, limits({ maxTotalBytes: 9 * MB }), undefined, NOW);
    expect(r.deleted).toBe(1);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(true);
    expect(fs.existsSync(c)).toBe(true);
  });

  it('never deletes recently modified files, even over the size limit', async () => {
    const fresh = makeFile(root, stderrName(1), 4 * MB, 10 * 60 * 1000);
    const r = await pruneLogs(root, limits({ maxTotalBytes: 1 * MB, maxAgeMs: 1 }), undefined, NOW);
    expect(r.deleted).toBe(0);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('protects a file not touched for 3 hours only when the protection window is longer', async () => {
    const f = makeFile(root, stderrName(1), 10, 3 * HOUR);
    await pruneLogs(root, limits({ maxAgeMs: HOUR, protectMs: DAY }), undefined, NOW);
    expect(fs.existsSync(f)).toBe(true);
    await pruneLogs(root, limits({ maxAgeMs: HOUR, protectMs: 2 * HOUR }), undefined, NOW);
    expect(fs.existsSync(f)).toBe(false);
  });

  it('never deletes the own file', async () => {
    const own = makeFile(root, stderrName(1), 10, 30 * DAY);
    const other = makeFile(root, stderrName(2), 10, 30 * DAY);
    await pruneLogs(root, limits(), own, NOW);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it('only touches the bridge log names, directly inside the folder', async () => {
    const others = [
      makeFile(root, 'notes.txt', 10, 90 * DAY),
      makeFile(root, 'native_host_stderr_windows_20261201_062855.log.bak', 10, 90 * DAY),
      makeFile(root, 'native_host_stderr_windows_2026.log', 10, 90 * DAY),
    ];
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const nested = makeFile(sub, stderrName(1), 10, 90 * DAY);
    // a directory that has a matching name, with a matching file inside
    const dirNamed = path.join(root, stderrName(2));
    fs.mkdirSync(dirNamed);
    const inside = makeFile(dirNamed, stderrName(3), 10, 90 * DAY);
    const mine = makeFile(root, stderrName(4), 10, 90 * DAY);

    await pruneLogs(root, limits(), undefined, NOW);

    for (const f of [...others, nested, inside]) expect(fs.existsSync(f)).toBe(true);
    expect(fs.existsSync(mine)).toBe(false);
  });

  it('does not follow links or junctions out of the folder', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-log-outside-'));
    try {
      const victim = makeFile(outside, stderrName(1), 10, 90 * DAY);
      let linked = false;
      // a junction needs no privilege on Windows; on Unix it is a plain directory symlink
      try {
        fs.symlinkSync(outside, path.join(root, stderrName(2)), 'junction');
        linked = true;
      } catch {
        // cannot create links here
      }
      // a file symlink with a matching name pointing at a file outside the folder
      try {
        fs.symlinkSync(victim, path.join(root, stderrName(3)), 'file');
      } catch {
        // needs privilege on Windows
      }
      await pruneLogs(root, limits(), undefined, NOW);
      expect(fs.existsSync(victim)).toBe(true);
      if (linked) expect(fs.existsSync(path.join(root, stderrName(2)))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('survives a missing folder', async () => {
    const r = await pruneLogs(path.join(root, 'nope'), limits(), undefined, NOW);
    expect(r).toEqual({ deleted: 0, freedBytes: 0, failed: 0 });
  });

  it('survives a file that disappears or cannot be deleted', async () => {
    const f = makeFile(root, stderrName(1), 10, 30 * DAY);
    const spy = jest.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(new Error('EBUSY'));
    try {
      const r = await pruneLogs(root, limits(), undefined, NOW);
      expect(r.failed).toBe(1);
      expect(fs.existsSync(f)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  const onWindows = process.platform === 'win32' ? it : it.skip;
  onWindows(
    'does not delete a file that another process still has open (Windows)',
    async () => {
      const f = path.join(root, stderrName(1));
      const holder = path.join(root, 'hold.js');
      fs.writeFileSync(holder, "console.error('x');setTimeout(function(){},6000);");
      // Same redirection the launcher uses: cmd holds the file open while the child runs.
      const child = spawn(
        'cmd.exe',
        ['/d', '/s', '/c', `""${process.execPath}" "${holder}" 2>> "${f}""`],
        { windowsVerbatimArguments: true, stdio: 'ignore' },
      );
      try {
        for (let i = 0; i < 50 && !(fs.existsSync(f) && fs.statSync(f).size > 0); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(fs.existsSync(f)).toBe(true);
        const t = new Date(NOW - 30 * DAY);
        fs.utimesSync(f, t, t);
        const r = await pruneLogs(root, limits(), undefined, NOW);
        expect(r.failed).toBe(1);
        expect(r.deleted).toBe(0);
        expect(fs.existsSync(f)).toBe(true);
      } finally {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
    },
    20000,
  );
});

describe('launchers (stub host, no real bridge)', () => {
  const scripts = path.join(__dirname, '..', 'scripts');
  const stub =
    "process.stderr.write('stub-stderr\\n');" +
    'process.stdout.write(JSON.stringify({dir:process.env.MCP_CHROME_LOG_DIR||null,own:process.env.MCP_CHROME_STDERR_LOG||null}));';

  function install(name: string): string {
    const bin = path.join(root, 'dist');
    fs.mkdirSync(bin);
    fs.copyFileSync(path.join(scripts, name), path.join(bin, name));
    fs.writeFileSync(path.join(bin, 'index.js'), stub);
    return path.join(bin, name);
  }

  const onWindows = process.platform === 'win32' ? it : it.skip;
  onWindows(
    'run_host.bat passes the log folder and own file, and stdout stays the host output',
    () => {
      const launcher = install('run_host.bat');
      const r = spawnSync('cmd.exe', ['/d', '/c', launcher], {
        env: { ...process.env, LOCALAPPDATA: root, CHROME_MCP_NODE_PATH: process.execPath },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      const logs = path.join(root, 'mcp-chrome-bridge', 'logs');
      const seen = JSON.parse(r.stdout);
      expect(seen.dir).toBe(logs);
      expect(path.dirname(seen.own)).toBe(logs);
      expect(path.basename(seen.own)).toMatch(LOG_FILE_PATTERN);
      expect(fs.readFileSync(seen.own, 'utf8')).toContain('stub-stderr');
    },
    30000,
  );

  const onUnix = process.platform !== 'win32' ? it : it.skip;
  onUnix(
    'run_host.sh passes the log folder and own file, and never deletes other logs',
    () => {
      const launcher = install('run_host.sh');
      fs.chmodSync(launcher, 0o755);
      const state = path.join(root, 'state');
      const home = path.join(root, 'home');
      const logs = defaultLogDir({ XDG_STATE_HOME: state }, process.platform, home);
      fs.mkdirSync(logs, { recursive: true });
      fs.mkdirSync(home);
      // more files than the old "keep 5" rotation allowed, all recent: a second bridge may own them
      const existing: string[] = [];
      for (let i = 0; i < 8; i++) {
        existing.push(makeFile(logs, `native_host_stderr_unix_20261201_0000${i}0.log`, 10, 0));
      }
      const r = spawnSync('bash', [launcher], {
        env: {
          ...process.env,
          HOME: home,
          XDG_STATE_HOME: state,
          CHROME_MCP_NODE_PATH: process.execPath,
        },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      const seen = JSON.parse(r.stdout);
      expect(seen.dir).toBe(logs);
      expect(fs.readFileSync(seen.own, 'utf8')).toContain('stub-stderr');
      for (const f of existing) expect(fs.existsSync(f)).toBe(true);
    },
    30000,
  );
});
