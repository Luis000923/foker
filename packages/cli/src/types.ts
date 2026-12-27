export interface Flag {
  name: string;
  type: 'boolean' | 'string' | 'string[]';
  description: string;
  default: boolean | string | string[];
  short?: string;
}
export interface Message {
  code: string;
  message: string;
  hint?: string;
}
export interface Context {
  env: NodeJS.ProcessEnv;
  confirm?: (message: string) => Promise<boolean>;
  /** Pregunta con respuesta libre (solo TTY). Rechaza con FKR-INP-001 si el usuario interrumpe (Ctrl+C/EOF). */
  prompt?: (message: string) => Promise<string>;
  trustBaseDir?: string;
  /** Lee stdin completo (hooks de anfitriones). */
  stdin?: () => Promise<string>;
  /** Standard input and output without decoding, for a filter that must not change what it does not understand. */
  bytes?: { read(): Promise<Buffer>; write(data: Uint8Array): void };
  display(message: string): void;
  cwd: string;
  flags: Record<string, boolean | string | string[]>;
  args: string[];
  nonInteractive: boolean;
  color: boolean;
  log(message: string): void;
}
export interface Result {
  errors?: Message[];
  human?: string;
  json?: boolean;
  /** For `--compact`: what matters of `data`, chosen by the command. Without it, `data` is shortened. */
  compact?: unknown;
  /**
   * `human` says everything that a decision needs, errors and doubts included. `--compact` may then print it when it is
   * the shorter of the two (ADR-074).
   */
  whole?: boolean;
  /** Name of the file that keeps the whole answer, when the arguments do not tell it from another of the same command. */
  keepAs?: string;
  data: unknown;
  warnings: Message[];
  exitCode: number;
}
export interface Command {
  name: string;
  description: string;
  flags: Flag[];
  maxArgs: number;
  run(ctx: Context): Promise<Result>;
}
export function flag(name: string, type: Flag['type'], description: string): Flag {
  return { name, type, description, default: type === 'boolean' ? false : type === 'string[]' ? [] : '' };
}
