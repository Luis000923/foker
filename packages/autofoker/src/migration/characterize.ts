import type { FieldSeen, FormSample } from './discovery.js';
import type { Inventory } from './inventory.js';

/**
 * Requests that record how the original answers, made from what its pages declare. They hold no expected result: the
 * original gives it when the baseline is recorded, defects included. What needs data that nobody declared, as a right
 * password, stays for the agent to write.
 */

export interface GeneratedStep {
  path: string;
  form?: Record<string, string>;
}
export interface GeneratedScenario {
  id: string;
  title: string;
  covers: string[];
  steps: GeneratedStep[];
}

const clip = (text: string, field: FieldSeen) =>
  field.maxlength && /^[1-9]\d*$/.test(field.maxlength) ? text.slice(0, Number(field.maxlength)) : text;

/** A value that the declared limits accept. Addresses and names are reserved for examples. */
export function acceptable(field: FieldSeen): string {
  if (field.options.length) return field.options[0] ?? '';
  switch (field.type) {
    case 'email':
      return 'persona@example.test';
    case 'number':
    case 'range':
      return field.min ?? (field.max && Number(field.max) < 1 ? field.max : '1');
    case 'date':
      return field.min ?? '2030-01-15';
    case 'time':
      return field.min ?? '10:00';
    case 'datetime-local':
      return field.min ?? '2030-01-15T10:00';
    case 'tel':
      return clip('5550100', field);
    case 'url':
      return 'https://example.test/';
    case 'password':
      return 'not-the-password';
    default:
      return clip(/mail|correo/i.test(field.name) ? 'persona@example.test' : 'Prueba', field);
  }
}

/** Values just outside a declared limit: the browser stops them, and a request does not go through a browser. */
export function beyond(field: FieldSeen): string[] {
  const out: string[] = [];
  const number = (text: string | null) => (text !== null && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : null);
  const min = number(field.min);
  const max = number(field.max);
  if (min !== null) out.push(String(min - 1));
  if (max !== null) out.push(String(max + 1));
  if (field.maxlength && /^\d{1,4}$/.test(field.maxlength) && Number(field.maxlength) < 2000)
    out.push('x'.repeat(Number(field.maxlength) + 1));
  if (/^(number|date|email)$/.test(field.type)) out.push('no-valid');
  if (field.type === 'select') out.push('not-an-option');
  return out.slice(0, 3);
}

const isFile = (f: FormSample) => f.fields.some((x) => x.type === 'file');

export function characterize(inventory: Inventory, wanted: (component: string) => boolean): GeneratedScenario[] {
  const { forms = [], parameters = {} } = inventory;
  const addresses = new Map<string, { id: string; path: string }>();
  for (const c of inventory.components)
    if (c.kind === 'page') for (const s of c.sources) addresses.set(s.replace(/:\d+$/, ''), { id: c.id, path: c.name });
  const list: GeneratedScenario[] = [];
  for (const [file, names] of Object.entries(parameters)) {
    const page = addresses.get(file);
    if (!page || !wanted(page.id)) continue;
    const name = names[0] as string;
    const at = (value: string) => ({ path: `${page.path}?${encodeURIComponent(name)}=${encodeURIComponent(value)}` });
    list.push({
      id: `query-${page.id.toLowerCase()}`,
      title: `${page.path} with ${name}: present, unknown, not a number and with markup`,
      covers: [page.id],
      steps: ['1', '999999', 'abc', '<b>'].map(at),
    });
  }
  const seen = new Set<string>();
  for (const form of forms) {
    const page = addresses.get(form.page);
    // A file cannot be sent as text, and a form in a fragment has no address of its own.
    if (!page || isFile(form) || !form.fields.length || !wanted(form.component) || seen.has(form.component)) continue;
    seen.add(form.component);
    const names = parameters[form.page] ?? [];
    const query = names.includes('id') ? '?id=1' : '';
    const visible = form.fields.filter((f) => f.type !== 'hidden');
    if (!visible.length) continue;
    const good = Object.fromEntries(visible.map((f) => [f.name, acceptable(f)]));
    const blank = Object.fromEntries(visible.map((f) => [f.name, '']));
    const send = (values: Record<string, string>): GeneratedStep =>
      form.method === 'GET'
        ? { path: `${page.path}?${new URLSearchParams(values)}` }
        : { path: `${page.path}${query}`, form: values };
    const limits = visible.flatMap((f) => beyond(f).map((value) => send({ ...good, [f.name]: value })));
    list.push({
      id: `form-${form.component.toLowerCase()}`,
      title: `${page.path}: empty, outside each declared limit, and accepted`,
      covers: [...new Set([page.id, form.component])],
      // The accepted one goes last: it may change the data that the others read.
      steps: [{ path: `${page.path}${query}` }, send(blank), ...limits.slice(0, 20), send(good)],
    });
  }
  return list;
}
