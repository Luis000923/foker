/** Command lines for the .cmd/.bat shims of Windows (ADR-022), built on any platform. */
import { describe, expect, it } from 'vitest';
import { buildSpawnCommand, systemCmd } from '../src/exec.js';

const SHIM = 'C:\\Program Files\\nodejs\\npm.cmd';
const build = (exe: string, args: string[], env: NodeJS.ProcessEnv = { SystemRoot: 'C:\\Windows' }) =>
  buildSpawnCommand(exe, args, 'win32', env);

describe('command processor', () => {
  it('is the one of the installation, never ComSpec nor a bare name found in the project', () => {
    expect(systemCmd({ SystemRoot: 'D:\\Win', ComSpec: 'C:\\repo\\evil.exe' })).toBe('D:\\Win\\System32\\cmd.exe');
    expect(systemCmd({ windir: 'E:\\Windows' })).toBe('E:\\Windows\\System32\\cmd.exe');
    expect(systemCmd({ SYSTEMROOT: 'D:\\Win' })).toBe('D:\\Win\\System32\\cmd.exe');
    for (const env of [{}, { ComSpec: 'cmd.exe' }, { SystemRoot: 'repo\\win' }, { SystemRoot: '\\\\host\\share' }])
      expect(systemCmd(env)).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(build(SHIM, ['test'], { ComSpec: 'C:\\repo\\evil.exe' }).executable).not.toContain('evil');
  });
});

describe('shim arguments', () => {
  it('quotes the path and passes only arguments without a meaning for cmd.exe', () => {
    expect(build(SHIM, ['run', '--filter=@foker/cli', 'a_b', '1.0,2']).args).toEqual([
      '/d',
      '/s',
      '/c',
      `""${SHIM}" run --filter=@foker/cli a_b 1.0,2"`,
    ]);
  });
  it('refuses every other ASCII character in an argument, and any that could end the quoting of the path', () => {
    const allowed = /[A-Za-z0-9_@+=:,./\\-]/;
    for (let code = 0; code < 128; code++) {
      const char = String.fromCharCode(code);
      const run = () => build(SHIM, [`a${char}b`]);
      if (allowed.test(char)) expect(run, char).not.toThrow();
      else expect(run, JSON.stringify(char)).toThrow(/inseguro para cmd/);
    }
    for (const char of ['"', '%', '&', '|', '<', '>', '^', '!', '(', ')', '\n', '\r', '\0'])
      expect(() => build(`C:\\a${char}b\\x.cmd`, []), JSON.stringify(char)).toThrow(/inseguro para cmd/);
    expect(() => build(SHIM, [''])).toThrow(/inseguro para cmd/);
    expect(() => build(SHIM, ['\u2028'])).toThrow(/inseguro para cmd/);
  });
  it('programs that are not shims never go through cmd.exe', () => {
    const args = ['a b', '&calc', '%PATH%'];
    const direct = build('C:\\x\\node.exe', args);
    expect(direct).toEqual({ executable: 'C:\\x\\node.exe', args, windowsVerbatimArguments: false });
  });
});
