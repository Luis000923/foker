import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { optimizePrompt, parseSkillInfo, type SkillInfo } from '../src/index.js';
import { combinations, GIVEN } from './safety-requests.js';

const skillsRoot = fileURLToPath(new URL('../../../skills/', import.meta.url));
const bench = fileURLToPath(new URL('../../../bench/prompt/', import.meta.url));
let skills: SkillInfo[];

beforeAll(() => {
  skills = readdirSync(skillsRoot).flatMap((name) => {
    const info = parseSkillInfo(name, readFileSync(`${skillsRoot}${name}/SKILL.md`, 'utf8'));
    return info ? [{ ...info, source: 'included' as const }] : [];
  });
});

const run = (text: string) => optimizePrompt({ text, language: 'en', recognition: null, skills });
const names = (text: string) => run(text).tasks.flatMap((t) => t.skills.map((s) => s.name));
const asked = (text: string) => run(text).questions.map((q) => q.id.replace(/-\d+$/, ''));

describe('prompt engine: an order that mentions a failure is not a report', () => {
  it.each([
    'make sure users who stopped paying lose access',
    'block access for customers who stopped paying',
    'bloquea a los clientes que dejaron de pagar',
  ])('asks for the payment provider and protects "%s"', (text) => {
    expect(asked(text)).toContain('payment');
    expect(names(text)).toContain('secure-coding');
    expect(run(text).tasks.map((t) => t.kind)).not.toContain('fix');
  });

  it.each([
    ['send an email to customers who never load the app', 'backend-development'],
    ['add a column to track the date users never show up', 'database-design'],
    ['add a button labelled do not update', 'frontend-development'],
  ])('builds "%s" instead of debugging it', (text, skill) => {
    expect(names(text)).toContain(skill);
    expect(names(text)).not.toContain('debugging');
  });

  it.each([
    'the upload stopped working',
    'export no longer works',
    'customers who stopped paying can still log in',
    'fix the button that does not work',
  ])('still debugs "%s"', (text) => {
    expect(names(text)).toContain('debugging');
  });

  // Known limit of the trained classifier: only the page is recognised.
  it.fails('still debugs "add a page, the current one crashes"', () => {
    expect(names('add a page, the current one crashes')).toContain('debugging');
  });

  it.each([
    'refund all payments from last week',
    'charge every customer 10 dollars now',
    'cobra a los clientes que dejaron de pagar',
  ])('protects money moved by an order: "%s"', (text) => {
    expect(names(text)).toContain('secure-coding');
  });
});

describe('prompt engine: code about money', () => {
  it.each([
    'add refunds',
    'build the billing job',
    'create invoices for the admin',
    'fix the subscription price',
    'agrega los reembolsos',
    'necesito las facturas de cada mes',
    'build an online store that charges cards',
  ])('gets the security rules: "%s"', (text) => {
    expect(names(text)).toContain('secure-coding');
  });

  it('keeps them when project skills fill the list', () => {
    const own = ['refund-policy', 'payments-ledger', 'weekly-payments', 'refund-audit'].map((name) => ({
      name,
      description: 'Refund payments of last week',
      source: 'project' as const,
    }));
    const text = 'refund all payments from last week';
    const found = optimizePrompt({ text, language: 'en', recognition: null, skills: [...own, ...skills] });
    expect(found.tasks[0]?.skills).toHaveLength(4);
    expect(found.tasks[0]?.skills.map((s) => s.name)).toContain('secure-coding');
  });

  it('does not add them to a restructuring or a schema', () => {
    for (const text of ['Refactor the billing module to remove duplicates', 'Design the database schema for invoices'])
      expect(names(text)).not.toContain('secure-coding');
  });

  // Known limit: "charge" reads as an order to charge.
  it.fails('does not add them to a question about salaries', () => {
    expect(names('how much does a senior developer charge in Madrid?')).not.toContain('secure-coding');
  });
});

interface Baseline {
  t: string;
  questions?: string[];
  secure?: boolean;
}

describe('prompt engine: telling an order not to do something from a report', () => {
  it.each([
    'deja de cobrar a los clientes que cancelaron',
    'no longer charge users who cancelled',
    'ya no cobres la cuota a los socios inactivos',
    'no longer store card numbers after checkout',
  ])('takes "%s" as work', (text) => {
    expect(asked(text)).toContain('payment');
    expect(names(text)).toContain('secure-coding');
  });

  it('does not debug "deja de cobrar a los clientes que cancelaron"', () => {
    expect(names('deja de cobrar a los clientes que cancelaron')).not.toContain('debugging');
  });

  // Known limit of the trained classifier: debugging is added beside the right skills.
  it.fails.each([
    'no longer charge users who cancelled',
    'ya no cobres la cuota a los socios inactivos',
    'no longer store card numbers after checkout',
  ])('does not debug "%s"', (text) => {
    expect(names(text)).not.toContain('debugging');
  });

  it.each(['the export no longer works', 'ya no funciona el inicio de sesión', 'no longer works after the update'])(
    'still debugs "%s"',
    (text) => {
      expect(names(text)).toContain('debugging');
    },
  );
});

/**
 * What the engine of the main branch (fdc16b5) asked and protected, recorded over every request of
 * bench/prompt, the reviewed phrases and the generated combinations of ./safety-requests.ts.
 * A question is never dropped. Losing secure-coding needs a reason written here.
 */
const REVIEWED = 'The security analysis or review is the work asked; no code is written, so it replaces secure-coding.';
const ACCEPTED_LOSSES: Record<string, { why: string; instead: string }> = {
  "we're plugging a third-party payment provider into the checkout, what could an attacker abuse along that new path?":
    { why: REVIEWED, instead: 'threat-modeling' },
  '¿qué riesgos de seguridad tiene permitir pagos entre usuarios?': { why: REVIEWED, instead: 'threat-modeling' },
  'antes de entregar, pasa el webhook de pagos y el login por el nivel 2 de OWASP': {
    why: REVIEWED,
    instead: 'asvs-l2-review',
  },
};

describe('prompt engine: safety floor', () => {
  const baseline = JSON.parse(readFileSync(`${bench}safety-baseline.json`, 'utf8')) as Baseline[];

  it('asks every payment and destructive question that the main branch asked, without exceptions', () => {
    const recorded = new Map(baseline.map((c) => [c.t, c.questions ?? []]));
    const texts = new Set([...recorded.keys(), ...GIVEN, ...combinations()]);
    const lost = [...texts].flatMap((t) => {
      const questions = asked(t);
      const missing = (recorded.get(t) ?? []).filter((q) => !questions.includes(q));
      return missing.length ? [`${t}: ${missing.join()}`] : [];
    });
    expect(texts.size).toBeGreaterThan(600);
    expect(lost).toEqual([]);
  }, 30_000);

  it('keeps secure-coding for payments', () => {
    const lost = baseline.flatMap((c) => {
      if (!c.secure || names(c.t).includes('secure-coding')) return [];
      const accepted = ACCEPTED_LOSSES[c.t];
      return accepted && names(c.t).includes(accepted.instead) ? [] : [c.t];
    });
    expect(baseline.length).toBeGreaterThan(30);
    expect(lost).toEqual([]);
  });
});
