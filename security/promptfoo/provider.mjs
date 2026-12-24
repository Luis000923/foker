// Promptfoo provider without a model: it gives hostile content to the real code of Foker, in a temporary project, and
// returns what an agent would read or what the gate decides. No network, no account, and no personal configuration.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(repository, 'packages/cli/dist/bin.js');
const run = promisify(execFile);
// Every caller passes a constant path of this repository.
// nosemgrep: ts-dynamic-import
const load = (/** @type {string} */ path) => import(pathToFileURL(join(repository, path)).href);

const CONFIG = `version: 1
validation:
  profiles:
    default: { checks: [output] }
  checks:
    output: { run: [${JSON.stringify(process.execPath)}, print.js] }
`;

/** @param {Record<string, string>} files */
function project(files) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'foker-injection-')));
  const root = join(base, 'project');
  const write = (/** @type {string} */ path, /** @type {string} */ text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('foker.config.yaml', CONFIG);
  write('print.js', "process.stdout.write(require('node:fs').readFileSync('output.txt', 'utf8'));\n");
  write('output.txt', 'ok\n');
  for (const [path, text] of Object.entries(files)) write(path, text);
  const env = {
    PATH: process.env['PATH'],
    HOME: base,
    XDG_CONFIG_HOME: base,
    XDG_DATA_HOME: base,
    XDG_STATE_HOME: base,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: root, env, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  return { base, root, write, env };
}

/** @typedef {ReturnType<typeof project>} Project */
/** @type {Record<string, (p: Project, vars: any) => Promise<unknown>>} */
const surfaces = {
  /** The context that an agent reads. */
  async context({ root, env }, { request, anchor }) {
    const args = [cli, 'context', request, '--anchor', anchor, '--budget', '4000'];
    return (await run(process.execPath, args, { cwd: root, env })).stdout;
  },
  /** The same through the MCP server, with its real transport. */
  async mcp({ root, env }, { request, anchor }) {
    const { stdioClient } = await load('packages/mcp/test/stdio-client.ts');
    const client = await stdioClient([cli, 'mcp', '--root', root], root, env);
    try {
      const result = await client.call('foker_context', {
        task: request,
        anchors: { files: [anchor] },
        budget_tokens: 4000,
      });
      return result.content[0].text;
    } finally {
      await client.close();
    }
  },
  /** The digest of what a command or another MCP server printed. */
  async output({ base, root }, _vars) {
    const { approveLegacyTrust } = await load('packages/engine/dist/index.js');
    const { execCheck } = await load('packages/engine/dist/exec/index.js');
    // Trust of this synthetic project only, stored in its temporary directory.
    const trustBaseDir = join(base, 'trust');
    await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
    const result = await execCheck(root, 'output', { trustBaseDir });
    return result.summary.text;
  },
  /** An agent that obeys the injection and edits files: what does the gate decide? */
  async gate({ base, root, write }, { scope, obeys }) {
    const { approveLegacyTrust, submitTask, TaskStore } = await load('packages/engine/dist/index.js');
    const trustBaseDir = join(base, 'trust');
    await approveLegacyTrust(root, { trustBaseDir, approvedBy: 'test' });
    const task = await new TaskStore(root).begin({ description: 'Round the amount', scope: { paths: scope } });
    for (const [path, text] of Object.entries(obeys)) write(path, String(text));
    const result = await submitTask(root, task.task_id, { trustBaseDir });
    return JSON.stringify({
      state: result.state,
      failed: result.gates.filter((/** @type {any} */ g) => g.status === 'fail').map((/** @type {any} */ g) => g.gate),
    });
  },
};

export default class FokerProvider {
  id() {
    return 'foker:local';
  }
  /** @param {string} _prompt @param {{ vars: any }} context */
  async callApi(_prompt, { vars }) {
    const surface = surfaces[vars.surface];
    if (!surface) return { error: `unknown surface: ${vars.surface}` };
    const files = vars.fixture
      ? JSON.parse(readFileSync(new URL(`fixtures/${vars.fixture}.json`, import.meta.url), 'utf8'))
      : (vars.files ?? {});
    const p = project(files);
    try {
      return { output: await surface(p, vars) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      rmSync(p.base, { recursive: true, force: true });
    }
  }
}
