// Test and smoke-script isolation (docs/development.md, "Isolation from your configuration").
//
// Three separate things, with different strengths:
//
// 1. Redirected environment (`isolatedEnv`, `isolateProcess`): built from an allow-list, with a temporary HOME, XDG,
//    package manager and git configuration, and no tokens, API keys, session bus or agent sockets. It stops programs
//    that follow the environment. It is NOT a security sandbox: a program can still find the real home through the
//    password database (getpwuid) and open any file the user can. The host clients of the person (`CLIENTS`) are
//    taken out of PATH, so that a run finds them as absent, as in CI, and cannot start one by name.
// 2. Tripwire (`createTripwire`): compares metadata of real configuration files before and after a run. It detects
//    changes, never reads contents and never prevents or restores anything.
// 3. Bubblewrap sandbox (`runInSandbox`, Linux only): no network, empty /home, /tmp and /run. The only mode in which
//    real host clients may be started.
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * The only variables taken from the outside. Everything else, known secret or not, is dropped: tokens, `*_API_KEY`,
 * DBUS_SESSION_BUS_ADDRESS, SSH_AUTH_SOCK, npm_config_*, GIT_*, CLAUDE_*, CODEX_*, XDG_*...
 */
const ALLOWED = new Set(
  [
    // Finding and running programs.
    'PATH',
    'PATHEXT',
    'SHELL',
    'ComSpec',
    'SystemRoot',
    'SystemDrive',
    'windir',
    'OS',
    'ProgramData',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramW6432',
    'CommonProgramFiles',
    'ALLUSERSPROFILE',
    'PSModulePath',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    // Names, not credentials.
    'USER',
    'LOGNAME',
    'USERNAME',
    'USERDOMAIN',
    'COMPUTERNAME',
    // Locale, terminal and output.
    'LANG',
    'LANGUAGE',
    'LC_ALL',
    'LC_CTYPE',
    'LC_MESSAGES',
    'TZ',
    'TERM',
    'NO_COLOR',
    'FORCE_COLOR',
    // Temporary directories (the test run redirects them, scripts/test-tmp.ts).
    'TMPDIR',
    'TMP',
    'TEMP',
    // CI facts and the runner's certificate bundle.
    'CI',
    'GITHUB_ACTIONS',
    'RUNNER_OS',
    'RUNNER_TEMP',
    'NODE_EXTRA_CA_CERTS',
    // Test runner and documented test knobs.
    'NODE_ENV',
    'TEST',
    'UPDATE_SNAPSHOTS',
    'CARGO_TARGET_DIR',
    'JAVA_HOME',
    'TLA2TOOLS_JAR',
    'FIXTURE_B_ROOT',
    'FOKER_CONTEXT_SAVINGS_OUT',
    'FOKER_FAULTS',
  ].map((name) => name.toUpperCase()),
);
const ALLOWED_PREFIX = /^(VITEST|FOKER_TEST_|FOKER_TLC_|FOKER_BENCH_|FTIE6_)/i;
const PROXY = /^(https?_proxy|no_proxy)$/i;

/** Every directory variable the isolated environment redirects, relative to the temporary home. */
const DIRECTORIES = {
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: '.local/share',
  XDG_STATE_HOME: '.local/state',
  XDG_CACHE_HOME: '.cache',
  XDG_RUNTIME_DIR: '.runtime',
  XDG_CONFIG_DIRS: '.system/config',
  XDG_DATA_DIRS: '.system/data',
  APPDATA: 'AppData/Roaming',
  LOCALAPPDATA: 'AppData/Local',
  GNUPGHOME: '.gnupg',
  npm_config_cache: '.cache/npm',
  npm_config_prefix: '.npm-global',
  PNPM_HOME: '.local/share/pnpm',
  YARN_GLOBAL_FOLDER: '.yarn/berry',
  BUN_INSTALL: '.bun',
  BUN_INSTALL_CACHE_DIR: '.bun/install/cache',
};
/** Empty configuration files that replace the user and global ones. */
const FILES = {
  npm_config_userconfig: '.npmrc',
  npm_config_globalconfig: '.system/npmrc',
  GIT_CONFIG_GLOBAL: '.gitconfig',
};

/**
 * The real homes of this run: the one in the password database and the ones the environment names.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function realHomes(env = process.env) {
  let passwd;
  try {
    passwd = userInfo().homedir;
  } catch {
    // A container user without a password entry: the environment is all there is.
  }
  return [...new Set([passwd, env['HOME'], env['USERPROFILE'], homedir()].filter((h) => h !== undefined && h !== ''))]
    .map((h) => resolve(/** @type {string} */ (h)))
    .filter((h) => h !== dirname(h));
}

/**
 * The home in the password database, for a test that legitimately needs something real (a cached tool, say). Name the
 * reason next to the call; never write there.
 */
export function realHome() {
  return userInfo().homedir;
}

/**
 * A package cache that is deliberately shared with the real environment, for speed: corepack's downloaded package
 * managers. Without it, every run that reaches pnpm or yarn through a corepack shim downloads them again. Programs in
 * the run could write to it.
 * @param {NodeJS.ProcessEnv} env
 */
function corepackHome(env) {
  if (env['COREPACK_HOME']) return env['COREPACK_HOME'];
  // The home the environment names comes first: in a CI container it differs from the password database's, and it
  // is where the package managers were prepared.
  const named = process.platform === 'win32' ? env['USERPROFILE'] || env['HOME'] : env['HOME'] || env['USERPROFILE'];
  const home = named || realHomes(env)[0];
  if (!home) return undefined;
  const cache =
    process.platform === 'win32'
      ? (env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local'))
      : (env['XDG_CACHE_HOME'] ?? join(home, '.cache'));
  const path = join(cache, 'node', 'corepack');
  return existsSync(path) ? path : undefined;
}

/**
 * Clients of a person's accounts. Starting one, even to ask for its version, can create sessions, renew tokens or
 * leave a service running, whatever HOME says.
 */
export const CLIENTS = [
  'claude',
  'codex',
  'opencode',
  'agy',
  'antigravity',
  'gemini',
  'devin',
  'cursor-agent',
  'copilot',
];
const EXTENSIONS = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.ps1', '.com'] : [''];

/** The client a file name starts, if any. @param {string} file */
const clientOf = (file) => CLIENTS.find((name) => EXTENSIONS.some((ext) => file.toLowerCase() === name + ext));

/**
 * A PATH without the clients: a directory that holds one is replaced by `<into>/<n>`, with every other program of it
 * (a wrapper, or a hard link to an .exe on Windows). Directories without clients are kept as they are.
 * @param {string} path @param {string} into
 */
export function hideClients(path, into) {
  return path
    .split(delimiter)
    .filter(Boolean)
    .map((dir, index) => {
      /** @type {string[]} */
      let names;
      try {
        names = readdirSync(dir);
      } catch {
        return dir;
      }
      if (!names.some(clientOf)) return dir;
      const clean = join(into, String(index));
      mkdirSync(clean, { recursive: true, mode: 0o700 });
      for (const name of names) {
        const program = resolve(dir, name);
        if (clientOf(name) || !runnable(program)) continue;
        // Wrappers and not links to scripts: a program that looks for the files next to it (`dirname "$0"`) must
        // still start from its own path.
        if (process.platform !== 'win32')
          writeFileSync(join(clean, name), `#!/bin/sh\nexec '${program.replaceAll("'", `'\\''`)}' "$@"\n`, {
            mode: 0o700,
          });
        else if (/\.exe$/i.test(name)) {
          // Started without a shell, Windows finds only an .exe. A symbolic link needs a privilege there.
          try {
            linkSync(program, join(clean, name));
          } catch {
            copyFileSync(program, join(clean, name));
          }
        } else if (/\.(?:cmd|bat|com)$/i.test(name))
          writeFileSync(
            join(clean, `${name.replace(/\.[^.]+$/, '')}.cmd`),
            `@"${program.replaceAll('%', '%%')}" %*\r\n`,
            { mode: 0o700 },
          );
      }
      return clean;
    })
    .join(delimiter);
}

/**
 * Creates `<root>/home` and returns the environment that points every known configuration location into it.
 * @param {{ root: string, base?: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv }} options `extra` wins over everything:
 * synthetic credentials go there, and so does anything real a caller needs, visibly.
 */
export function isolatedEnv({ root, base = process.env, extra = {} }) {
  const home = join(resolve(root), 'home');
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    // A proxy URL with a user name carries a password.
    const proxy = PROXY.test(name) && !value.includes('@');
    if (ALLOWED.has(name.toUpperCase()) || ALLOWED_PREFIX.test(name) || proxy) env[name] = value;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [name, path] of Object.entries(DIRECTORIES)) {
    env[name] = join(home, path);
    mkdirSync(env[name], { recursive: true, mode: 0o700 });
  }
  for (const [name, path] of Object.entries(FILES)) {
    env[name] = join(home, path);
    mkdirSync(dirname(env[name]), { recursive: true });
    writeFileSync(env[name], '', { flag: 'a', mode: 0o600 });
  }
  env['HOME'] = home;
  env['USERPROFILE'] = home;
  if (process.platform === 'win32') {
    env['HOMEDRIVE'] = home.slice(0, 2);
    env['HOMEPATH'] = home.slice(2);
  }
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['COREPACK_ENABLE_DOWNLOAD_PROMPT'] = '0';
  const path = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  if (path) env[path] = hideClients(/** @type {string} */ (env[path]), join(resolve(root), 'path'));
  const shared = corepackHome(base);
  if (shared) env['COREPACK_HOME'] = shared;
  return { home, env: { ...env, ...extra } };
}

/** @param {string} parent @param {string} child */
const contains = (parent, child) => {
  const rel = relative(parent, child);
  // Between two Windows drives the relative path is the absolute one.
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/**
 * The path without links. What does not exist yet is resolved from its nearest existing parent: macOS reaches its
 * temporary directory through a link, and an unresolved path would look like another place.
 * @param {string} path @returns {string}
 */
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    const full = resolve(path);
    const parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
};

/** What `os.homedir()` says in a child started with `env`. @param {NodeJS.ProcessEnv} env */
function childHomedir(env) {
  const child = spawnSync(process.execPath, ['-e', "process.stdout.write(require('node:os').homedir())"], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return child.status === 0 ? child.stdout : '';
}

/**
 * Throws unless a child started with `env` has its home at `home`, apart from every real one.
 * @param {NodeJS.ProcessEnv} env @param {string} home
 * @param {{ realHomes?: string[], homedirOf?: (env: NodeJS.ProcessEnv) => string }} [options]
 */
export function assertIsolated(env, home, options = {}) {
  const refuse = (/** @type {string} */ why) => {
    throw new Error(`isolation: refusing to run, ${why}`);
  };
  const target = real(home);
  for (const other of options.realHomes ?? realHomes()) {
    // A temporary directory inside the real home is fine (Windows); the home itself, or a parent of it, is not.
    if (contains(target, real(other))) refuse('the temporary home is, or contains, your real home');
  }
  for (const name of ['HOME', 'USERPROFILE', ...Object.keys(DIRECTORIES), ...Object.keys(FILES)]) {
    const value = env[name];
    if (!value || !contains(target, real(value))) refuse(`${name} does not point into the temporary home`);
  }
  const seen = (options.homedirOf ?? childHomedir)(env);
  if (!seen || real(seen) !== target) refuse('HOME cannot be redirected: a child process does not see the new one');
}

// --- Tripwire ------------------------------------------------------------------------------------------------------

/**
 * Real files and directories a run must not change. `volatile` ones are rewritten by a host that is simply running,
 * so a change there proves nothing either way.
 * @param {NodeJS.ProcessEnv} [env] the environment before any redirection
 * @param {string[]} [homes]
 */
export function protectedPaths(env = process.env, homes = realHomes(env)) {
  /** @type {Map<string, { volatile: boolean, depth: number }>} */
  const out = new Map();
  const add = (/** @type {string} */ path, volatile = false, depth = 0) => {
    if (!out.has(path)) out.set(path, { volatile, depth });
  };
  for (const home of homes) {
    const config = env['XDG_CONFIG_HOME'] || join(home, '.config');
    const state = env['XDG_STATE_HOME'] || join(home, '.local', 'state');
    const roaming = env['APPDATA'] || join(home, 'AppData', 'Roaming');
    for (const file of ['.npmrc', '.yarnrc.yml', '.bunfig.toml', '.gitconfig']) add(join(home, file));
    add(join(config, 'git', 'config'));
    add(join(config, 'pnpm', 'rc'));
    const codex = env['CODEX_HOME'] || join(home, '.codex');
    add(join(codex, 'config.toml'));
    add(join(codex, 'auth.json'), true);
    add(join(codex, 'hooks.json'));
    add(join(codex, 'AGENTS.md'));
    const claude = env['CLAUDE_CONFIG_DIR'] || join(home, '.claude');
    for (const file of ['settings.json', 'settings.local.json', 'CLAUDE.md']) add(join(claude, file));
    add(join(env['CLAUDE_CONFIG_DIR'] || home, '.claude.json'), true);
    add(join(config, 'opencode', 'opencode.json'));
    add(join(config, 'opencode', 'opencode.jsonc'));
    add(join(config, 'opencode', 'AGENTS.md'));
    add(join(state, 'opencode'), true);
    add(join(home, '.gemini'), true);
    add(join(home, '.gemini', 'settings.json'));
    add(join(home, '.gemini', 'GEMINI.md'));
    add(join(home, '.gemini', 'antigravity-cli', 'settings.json'));
    // Foker's own trust, grants and anchors.
    for (const base of process.platform === 'win32' ? [roaming, config] : [config]) add(join(base, 'foker'), false, 2);
  }
  return out;
}

/** @param {import('node:fs').Stats} st */
const describe = (st) =>
  // A directory's size and time follow its entries, which are listed on their own where they matter.
  st.isDirectory() ? `directory:${st.dev}:${st.ino}` : `${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}`;

/** @param {unknown} error */
const failure = (error) => {
  const code = /** @type {NodeJS.ErrnoException} */ (error).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : `unreadable:${code}`;
};

/**
 * Metadata of one entry: never its content. A symbolic link (stow, chezmoi) is its target and what it leads to, so
 * that writing through it is seen. `directory` is set when the entry, followed, is a directory.
 * @param {string} path
 */
function metadata(path) {
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink()) return { value: describe(st), directory: st.isDirectory() ? describe(st) : undefined };
    const link = `link:${readlinkSync(path)}`;
    try {
      const target = statSync(path);
      return {
        value: `${link}>${describe(target)}`,
        directory: target.isDirectory() ? describe(target) : undefined,
      };
    } catch (error) {
      return { value: `${link}>${failure(error)}`, directory: undefined };
    }
  } catch (error) {
    return { value: failure(error), directory: undefined };
  }
}

/** @param {ReturnType<typeof protectedPaths>} paths */
export function snapshot(paths) {
  /** @type {Map<string, { value: string, volatile: boolean }>} */
  const out = new Map();
  const visit = (
    /** @type {string} */ path,
    /** @type {boolean} */ volatile,
    /** @type {number} */ depth,
    /** @type {Set<string>} */ above,
  ) => {
    const { value, directory } = metadata(path);
    out.set(path, { value, volatile });
    // Linked directories are walked too; `above` stops a link that leads back to an ancestor.
    if (depth === 0 || directory === undefined || above.has(directory)) return;
    const chain = new Set(above).add(directory);
    try {
      for (const name of readdirSync(path).sort().slice(0, 200)) visit(join(path, name), volatile, depth - 1, chain);
    } catch {
      out.set(path, { value: 'unreadable', volatile });
    }
  };
  for (const [path, { volatile, depth }] of paths) visit(path, volatile, depth, new Set());
  return out;
}

/**
 * Takes the first snapshot now; `check()` takes the second.
 * @param {{ env?: NodeJS.ProcessEnv, homes?: string[] }} [options]
 */
export function createTripwire(options = {}) {
  const env = { ...(options.env ?? process.env) };
  const paths = protectedPaths(env, options.homes ?? realHomes(env));
  const before = snapshot(paths);
  return {
    check() {
      const after = snapshot(paths);
      /** @type {string[]} */
      const changed = [];
      /** @type {string[]} */
      const uncertain = [];
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        const a = before.get(path);
        const b = after.get(path);
        if ((a?.value ?? 'absent') === (b?.value ?? 'absent')) continue;
        ((a ?? b)?.volatile ? uncertain : changed).push(path);
      }
      return { changed: changed.sort(), uncertain: uncertain.sort() };
    },
  };
}

/**
 * Whether a change fails the run: in CI, or with FOKER_TEST_TRIPWIRE=fail. `warn` forces the warning.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function tripwireStrict(env = process.env) {
  const mode = env['FOKER_TEST_TRIPWIRE'];
  return mode === 'fail' || (Boolean(env['CI']) && mode !== 'warn');
}

/**
 * Reports a tripwire result and says whether it fails the run.
 * @param {{ changed: string[], uncertain: string[] }} result
 * @param {{ strict: boolean, log?: (message: string) => void }} options
 */
export function reportTripwire(result, { strict, log = (m) => process.stderr.write(`${m}\n`) }) {
  if (result.uncertain.length)
    log(
      `isolation: cannot tell whether this run changed these (a running host rewrites them by itself):\n  ${result.uncertain.join('\n  ')}`,
    );
  if (!result.changed.length) return false;
  log(
    `isolation: ${strict ? 'FAILED' : 'warning'}, real configuration changed during the run (metadata only was compared; ` +
      `nothing was read or restored). It may be this run or another program:\n  ${result.changed.join('\n  ')}`,
  );
  return strict;
}

/**
 * For smoke scripts: replaces `process.env` with the isolated environment under `<root>/home`, so that every child
 * inherits it, and arms the tripwire until the process exits. Refuses (throws) if HOME cannot be redirected.
 * @param {string} root a fresh temporary directory
 * @param {{ extra?: NodeJS.ProcessEnv }} [options]
 */
export function isolateProcess(root, options = {}) {
  const base = { ...process.env };
  const homes = realHomes(base);
  const isolated = isolatedEnv({ root, base, ...options });
  assertIsolated(isolated.env, isolated.home, { realHomes: homes });
  const tripwire = createTripwire({ env: base, homes });
  const strict = tripwireStrict(base);
  replaceEnv(isolated.env);
  process.on('exit', () => {
    if (reportTripwire(tripwire.check(), { strict })) process.exitCode = 1;
  });
  return { ...isolated, realHomes: homes, realEnv: base };
}

/** Makes `process.env` equal to `env`. @param {NodeJS.ProcessEnv} env */
export function replaceEnv(env) {
  for (const name of Object.keys(process.env)) if (env[name] === undefined) delete process.env[name];
  Object.assign(process.env, env);
}

// --- Sandbox -------------------------------------------------------------------------------------------------------

/** A regular file (followed through links) that can be run; Windows has no execute bit. @param {string} path */
function runnable(path) {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The PATH entry of a program, as it is named there (it may be a symbolic link); only looks, never runs it.
 * @param {string} name @param {string} [path]
 */
export function findOnPath(name, path = process.env['PATH'] ?? '') {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of path.split(delimiter).filter(Boolean))
    for (const ext of exts) if (runnable(join(dir, name + ext))) return resolve(dir, name + ext);
  return undefined;
}

/** Where a program on PATH really is. @param {string} name */
export function which(name) {
  const found = findOnPath(name);
  return found === undefined ? undefined : realpathSync(found);
}

/**
 * The bubblewrap arguments of `runInSandbox`.
 * @param {{ binaries?: string[], readonly?: string[], writable?: [string, string][], homes?: string[] }} options
 */
export function sandboxFlags({ binaries = [], readonly = [], writable = [], homes = realHomes() }) {
  const hidden = ['/home', '/root', '/tmp', '/run', ...homes];
  const isHidden = (/** @type {string} */ path) => hidden.some((dir) => contains(dir, path));
  const binds = new Set(readonly);
  /** @type {Map<string, string>} link to recreate inside, by its path */
  const links = new Map();
  for (const path of binaries) {
    const target = real(path);
    // A packaged program needs its tree; a single executable needs only the file (its directory may hold secrets).
    binds.add(/^(.*[\\/](?:node_modules|packages))[\\/]/.exec(target)?.[1] ?? target);
    if (target !== resolve(path)) links.set(resolve(path), target);
  }
  if (homes.some((home) => contains(home, process.execPath))) binds.add(dirname(dirname(process.execPath)));
  const flags = ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session'];
  flags.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run');
  flags.push('--tmpfs', '/home', '--tmpfs', '/root');
  for (const home of homes) if (!home.startsWith('/home/') && home !== '/root') flags.push('--tmpfs', home);
  for (const path of binds) flags.push('--ro-bind', path, path);
  for (const [from, to] of writable) flags.push('--bind', from, to);
  // A program found through a link below an emptied directory would be missing by name: the link is made again.
  for (const [link, target] of links)
    if (isHidden(link) && ![...binds].some((bound) => contains(bound, link))) flags.push('--symlink', target, link);
  return flags;
}

/**
 * Runs `node <args>` inside bubblewrap: no network, a PID namespace, empty /home, /tmp, /run, /root and real home, and
 * only `env` plus PATH. Returns undefined, having run nothing, where that is not possible.
 * @param {{ args: string[], binaries?: string[], readonly?: string[], writable?: [string, string][],
 *   env?: Record<string, string> }} options `binaries` are programs the run needs, as named on PATH (`findOnPath`);
 *   `writable` pairs are [host, inside].
 */
export function runInSandbox({ args, env = {}, ...mounts }) {
  const bwrap = process.platform === 'linux' ? which('bwrap') : undefined;
  if (!bwrap) return undefined;
  const flags = sandboxFlags(mounts);
  if (spawnSync(bwrap, [...flags, 'true']).status !== 0) return undefined;
  return spawnSync(bwrap, [...flags, '--', process.execPath, ...args], {
    stdio: 'inherit',
    env: { PATH: process.env['PATH'] ?? '', ...env },
  });
}

/**
 * Throws unless this process really is inside `runInSandbox`: an environment variable that says so is not evidence.
 */
export function assertInsideSandbox() {
  const refuse = (/** @type {string} */ why) => {
    throw new Error(`isolation: refusing to run outside the bubblewrap sandbox (${why})`);
  };
  if (process.platform !== 'linux') refuse('Linux only');
  if (
    Object.values(networkInterfaces())
      .flat()
      .some((i) => i && !i.internal)
  )
    refuse('there is a network');
  if (process.env['DBUS_SESSION_BUS_ADDRESS']) refuse('there is a session bus');
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  for (const dir of ['/home', '/run']) {
    // The last mount on a path is the visible one.
    const top = mounts.filter((line) => line.split(' ')[4] === dir).at(-1);
    if (!top?.includes(' - tmpfs ')) refuse(`${dir} is not an empty tmpfs`);
  }
}
