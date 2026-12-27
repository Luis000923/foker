#!/usr/bin/env node
import module from 'node:module';
import { createInterface, type Interface } from 'node:readline/promises';

// Caché de bytecode de V8 entre ejecuciones (Node ≥ 22.1): el arranque es sobre todo carga de módulos.
// Node la invalida por hash del contenido; NODE_DISABLE_COMPILE_CACHE=1 la desactiva. Debe activarse antes
// de cargar el resto, por eso main y core se importan de forma dinámica.
module.enableCompileCache?.();
const { FokerError } = await import('@foker/core');
const { main } = await import('./main.js');

// Una sola interfaz para toda la sesión: con varias, las líneas ya leídas de stdin se perderían.
let rl: Interface | undefined;
let cancelled = false;
const reader = () => {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stderr });
    // Ctrl+C o EOF durante una pregunta: se cancela la entrevista; nadie ha escrito todavía.
    rl.on('SIGINT', () => {
      cancelled = true;
      rl?.close();
    });
    rl.on('close', () => {
      cancelled = true;
    });
  }
  return rl;
};
const ask = async (message: string) => {
  if (cancelled) throw new FokerError('FKR-INP-001', 'Entrevista cancelada; no se escribió ningún archivo.');
  const controller = new AbortController();
  const input = reader();
  const onClose = () => controller.abort();
  input.once('close', onClose);
  try {
    return await input.question(message, { signal: controller.signal });
  } catch {
    process.stderr.write('\n');
    throw new FokerError('FKR-INP-001', 'Entrevista cancelada; no se escribió ningún archivo.');
  } finally {
    input.off('close', onClose);
  }
};

const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

try {
  process.exitCode = await main(process.argv.slice(2), process.env, {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    confirm: async (message) => /^(s|si|sí|y|yes)$/i.test((await ask(message)).trim()),
    prompt: ask,
    stdin: async () => (await readStdin()).toString('utf8'),
    bytes: {
      read: readStdin,
      write: (data) => {
        process.stdout.write(data);
      },
    },
    isTTY: Boolean(process.stdin.isTTY),
    stderrIsTTY: Boolean(process.stderr.isTTY),
  });
  if (cancelled && process.exitCode === 2) process.exitCode = 130;
} finally {
  rl?.close();
}
