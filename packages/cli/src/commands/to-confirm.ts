import { msg } from '@foker/autofoker';
import type { Message } from '../types.js';

/** Says which new tasks are paused because a person had stopped that same work. */
export const toConfirm = (ids: readonly string[] | undefined): Message[] =>
  ids?.length ? [{ code: 'FKR-INP-001', message: msg('cli.tasks.toConfirm', { ids: ids.join(', ') }) }] : [];
