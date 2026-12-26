/**
 * How much process a piece of work deserves (ADR-073). There is one engine: a mode only changes how the work is cut,
 * who does it and who reviews it. Every mode keeps the same scopes, protected paths, trust, gates, ledger and evidence.
 */

export const EXECUTION_MODES = ['direct', 'light', 'standard', 'advanced'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];
export type RequestedMode = ExecutionMode | 'auto';
export const isRequestedMode = (value: unknown): value is RequestedMode =>
  value === 'auto' || EXECUTION_MODES.includes(value as ExecutionMode);

export interface ExecutionPolicy {
  /** `never`: one agent does everything. `cheaper`: only when the numbers say so. `always`: each unit has its agent. */
  delegate: 'never' | 'cheaper' | 'always';
  /** Where the work is cut: nowhere, before what is risky, by size, or at each layer and kind of work. */
  split: 'none' | 'risk' | 'size' | 'layer';
  /** Who looks at the result besides the deterministic checks, which always run. */
  review: 'checks' | 'independent';
}

export const EXECUTION_POLICY: Readonly<Record<ExecutionMode, ExecutionPolicy>> = {
  direct: { delegate: 'never', split: 'none', review: 'checks' },
  light: { delegate: 'never', split: 'risk', review: 'checks' },
  standard: { delegate: 'cheaper', split: 'size', review: 'checks' },
  advanced: { delegate: 'always', split: 'layer', review: 'independent' },
};

/**
 * Limits in tokens of source code to change. They come from recorded sessions, not from taste: with about 1,050
 * tokens of source, one agent ended between 54,000 and 102,000 tokens of context, that is 35 to 75 for each token of
 * source over the start. `light` stops where the best of those cases would pass 160,000 tokens in one context, and
 * `direct` where the worst one would pass 130,000. `docs/adr/073` holds the evaluation and its limits.
 */
export const DIRECT_SOURCE_TOKENS = 1_500;
export const LIGHT_SOURCE_TOKENS = 4_000;
/** Ten units of `LIGHT_SOURCE_TOKENS`: more than one agent can keep in mind, whatever the cut. */
export const STANDARD_SOURCE_TOKENS = 40_000;

export interface WorkSignals {
  /** Tokens of the source files that change; null when nobody knows. */
  source_tokens: number | null;
  /** Layers or modules that change at the same time. */
  layers: number;
  /** What costs dear when it is wrong: auth, payments, data, security. */
  risk: readonly string[];
  /** Things that a person still has to decide, or that Foker could not read. */
  uncertain: number;
  /** Times this work already failed. */
  failures?: number;
}

export interface ExecutionChoice {
  mode: ExecutionMode;
  requested: RequestedMode;
  reasons: string[];
}

const raise = (mode: ExecutionMode, to: ExecutionMode): ExecutionMode =>
  EXECUTION_MODES.indexOf(mode) >= EXECUTION_MODES.indexOf(to) ? mode : to;

/** `auto` starts from the size and goes up for each reason that size does not show. A named mode is kept as asked. */
export function chooseMode(signals: WorkSignals, requested: RequestedMode = 'auto'): ExecutionChoice {
  if (requested !== 'auto') return { mode: requested, requested, reasons: ['asked for'] };
  const reasons: string[] = [];
  const size = signals.source_tokens;
  let mode: ExecutionMode =
    size === null
      ? 'standard'
      : size <= DIRECT_SOURCE_TOKENS
        ? 'direct'
        : size <= LIGHT_SOURCE_TOKENS
          ? 'light'
          : size <= STANDARD_SOURCE_TOKENS
            ? 'standard'
            : 'advanced';
  reasons.push(size === null ? 'size unknown' : `about ${size} tokens of source`);
  const up = (to: ExecutionMode, why: string) => {
    if (raise(mode, to) !== mode) reasons.push(why);
    mode = raise(mode, to);
  };
  if (signals.risk.length) up('light', `risk: ${signals.risk.join(', ')}`);
  if (signals.uncertain) up('standard', `${signals.uncertain} not decided or not readable`);
  if (signals.layers > 2 && mode !== 'direct') up('standard', `${signals.layers} layers change`);
  const failures = signals.failures ?? 0;
  if (failures) {
    const at = Math.min(EXECUTION_MODES.indexOf(mode) + failures, EXECUTION_MODES.length - 1);
    up(EXECUTION_MODES[at] as ExecutionMode, `failed ${failures} time(s)`);
  }
  return { mode, requested, reasons };
}

/** USD per million tokens, as the catalogue of the project declares them. */
export interface Price {
  input_per_mtok: number;
  output_per_mtok: number;
}

/** Measured in recorded sessions: what a subagent reads before it does anything. */
const AGENT_START_TOKENS = 12_000;
/** Tokens that the main session writes to hand over a unit by reference, and reads back as a report. */
const HANDOVER_OUTPUT = 400;
const REPORT_INPUT = 500;
/** A five-minute cache write costs 1.25 times the input. */
const CACHE_WRITE = 1.25;

/** Output that a change is expected to need. An estimate: it only orders two options, and no report shows it as a fact. */
export const expectedOutput = (sourceTokens: number): number => 1_000 + 10 * sourceTokens;

export interface RunAdvice {
  run: 'self' | 'delegate';
  why: string;
}

/**
 * Whether another agent should do a unit. A subagent pays its own start and a report, so it has to win that back with
 * a cheaper model. Without prices there is no evidence of a saving, and the work stays where its context already is.
 */
export function adviseRun(input: {
  mode: ExecutionMode;
  source_tokens: number | null;
  main: Price | null;
  worker: Price | null;
  /** `execution.mode: single` in the project: a person asked for one agent. */
  single?: boolean;
  failures?: number;
}): RunAdvice {
  if (input.single) return { run: 'self', why: 'the project asks for one agent' };
  const { delegate } = EXECUTION_POLICY[input.mode];
  if (delegate === 'never') return { run: 'self', why: `${input.mode}: starting an agent costs more than it gives` };
  if (delegate === 'always') return { run: 'delegate', why: `${input.mode}: each unit keeps its own context` };
  if (!input.main || !input.worker) return { run: 'self', why: 'no prices: a saving cannot be shown' };
  const output = expectedOutput(input.source_tokens ?? 0);
  const saved = (output * (input.main.output_per_mtok - input.worker.output_per_mtok)) / 1e6;
  const spent =
    ((AGENT_START_TOKENS + (input.source_tokens ?? 0)) * CACHE_WRITE * input.worker.input_per_mtok +
      HANDOVER_OUTPUT * input.main.output_per_mtok +
      REPORT_INPUT * CACHE_WRITE * input.main.input_per_mtok) /
    1e6;
  return saved > spent
    ? { run: 'delegate', why: 'a cheaper model wins back the start of an agent (estimate)' }
    : { run: 'self', why: 'too small to win back the start of an agent (estimate)' };
}
