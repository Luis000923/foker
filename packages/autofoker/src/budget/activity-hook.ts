import type { ActivityEvent, ActivityKind, ActivitySource } from './waste.js';
import { activityKey, recordActivity } from './waste.js';

/**
 * Safe activity hook (issue #26). Call it from anywhere: it never throws into the caller and stores metadata
 * only (ids, hashes, counts, durations). Free text is never accepted: `ref` is hashed before it is stored.
 */
export interface FokerActivity {
  kind: ActivityKind;
  /** Identifies what the event is about (task id, path, check name, plan text...). Only its hash is stored. */
  ref: string;
  session_id?: string | null;
  task_id?: string | null;
  agent?: string;
  /** Defaults to foker_managed: the hook is for events Foker performed or observed itself. */
  source?: ActivitySource;
  content_hash?: string | null;
  tokens?: number | null;
  tokens_saved?: number | null;
  refs?: number | null;
  duration_ms?: number | null;
  outcome?: 'ok' | 'fail' | null;
  tree_hash?: string | null;
  tier?: 'economy' | 'standard' | 'advanced' | 'frontier' | null;
  complexity?: 'low' | 'medium' | 'high' | null;
  independent?: boolean;
  effect?: string | null;
  operation?: string | null;
  before?: number | null;
  after?: number | null;
  unit?: 'tokens' | 'claims' | 'checkpoints' | 'micro_price' | null;
  evidence_kind?: 'limit' | 'hold' | 'measured' | null;
  observed?: number | null;
  currency?: string | null;
}

export interface ActivityHookOptions {
  clock?: () => number;
  /** Receives the failure code when recording is skipped. Defaults to a stderr line when FOKER_DEBUG is set. */
  warn?: (message: string) => void;
}

/** Stable hash of a text (plan, handoff, command) for `content_hash`/`tree_hash`. The text is not stored. */
export const activityHash = (text: string): string => activityKey(text);

function defaultWarn(message: string): void {
  if (process.env['FOKER_DEBUG']) process.stderr.write(`[foker:budget] ${message}\n`);
}

/** Records one Foker-observed event. Returns the stored event, or null when recording failed. */
export async function recordFokerActivity(
  root: string,
  event: FokerActivity,
  options: ActivityHookOptions = {},
): Promise<ActivityEvent | null> {
  try {
    return await recordActivity(
      root,
      {
        session_id: event.session_id ?? null,
        task_id: event.task_id ?? null,
        agent: event.agent ?? 'foker',
        kind: event.kind,
        raw_key: `${event.kind}:${event.ref}`,
        content_hash: event.content_hash ?? null,
        tokens: event.tokens ?? null,
        tier: event.tier ?? null,
        complexity: event.complexity ?? null,
        outcome: event.outcome ?? null,
        tree_hash: event.tree_hash ?? null,
        independent: event.independent === true,
        source: event.source ?? 'foker_managed',
        tokens_saved: event.tokens_saved ?? null,
        refs: event.refs ?? null,
        duration_ms: event.duration_ms ?? null,
        ...(event.effect
          ? {
              effect: event.effect,
              operation: event.operation ?? null,
              before: event.before ?? null,
              after: event.after ?? null,
              unit: event.unit ?? null,
              evidence_kind: event.evidence_kind ?? null,
              observed: event.observed ?? null,
              currency: event.currency ?? null,
            }
          : {}),
      },
      options.clock,
    );
  } catch (error) {
    // Telemetry must never break the operation it observes. Only the code is reported, never the message text.
    const code = (error as { code?: unknown })?.code;
    (options.warn ?? defaultWarn)(`activity ${event.kind} skipped (${typeof code === 'string' ? code : 'error'})`);
    return null;
  }
}

/** Binds a root and defaults so call sites stay one line: `const hook = activityHook(root, { session_id })`. */
export function activityHook(
  root: string,
  defaults: Partial<FokerActivity> = {},
  options: ActivityHookOptions = {},
): (event: Omit<FokerActivity, 'kind' | 'ref'> & Pick<FokerActivity, 'kind' | 'ref'>) => Promise<ActivityEvent | null> {
  return (event) => recordFokerActivity(root, { ...defaults, ...event }, options);
}
