import { afterEach, describe, expect, it } from 'vitest';
import { getMessageLanguage, MESSAGES, type MessageKey, msg, setMessageLanguage } from '../src/messages.js';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

afterEach(() => setMessageLanguage('es'));

describe('message catalog', () => {
  const entries = Object.entries(MESSAGES) as [MessageKey, { es: string; en: string }][];

  it('has Spanish and English text for every key, with the same placeholders', () => {
    expect(entries.length).toBeGreaterThan(50);
    for (const [key, template] of entries) {
      expect(template.es.trim(), key).not.toBe('');
      expect(template.en.trim(), key).not.toBe('');
      expect(placeholders(template.es), key).toEqual(placeholders(template.en));
    }
  });

  it('keeps technical tokens identical in both languages', () => {
    for (const [key, template] of entries) {
      const tokens = (t: string) =>
        (t.match(/--[a-z-]+|foker (?:autofoker|trust)|FKR-[A-Z]+-\d+|state\.json/g) ?? []).sort();
      expect(tokens(template.es), key).toEqual(tokens(template.en));
    }
  });

  it('defaults to Spanish and switches language', () => {
    expect(getMessageLanguage()).toBe('es');
    expect(msg('decision.emptyText')).toBe('decide: texto vacío');
    setMessageLanguage('en');
    expect(msg('decision.emptyText')).toBe('decide: empty text');
  });

  it('fills placeholders, leaves unknown ones visible and survives unknown keys or languages', () => {
    setMessageLanguage('en');
    expect(msg('tasks.unknownItem', { id: 'U01' })).toBe('Unknown item: U01');
    expect(msg('tasks.unknownItem')).toBe('Unknown item: {id}');
    expect(msg('nope.key' as MessageKey)).toBe('nope.key');
    setMessageLanguage('fr' as 'en');
    expect(getMessageLanguage()).toBe('es');
  });
});
