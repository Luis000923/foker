// tsc does not copy .cjs files: place the generated standalone validators next to the compiled output.
import { cpSync, rmSync } from 'node:fs';

const source = new URL('../src/generated/validators/', import.meta.url);
const target = new URL('../dist/generated/validators/', import.meta.url);
rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
