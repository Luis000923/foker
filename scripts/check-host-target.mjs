// Fails unless Node and rustc run natively on the processor of the given Rust target.
//
// Usage: node scripts/check-host-target.mjs <rust target>
import { execFileSync } from 'node:child_process';

const target = process.argv[2] ?? '';
const host = /^host: (\S+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1];
const arch = { x86_64: 'x64', aarch64: 'arm64' }[target.split('-')[0] ?? ''];
console.log(`target ${target}, rustc host ${host}, Node ${process.platform} ${process.arch}`);
if (host !== target || process.arch !== arch) {
  console.error('Node or rustc does not run natively on this target');
  process.exit(1);
}
