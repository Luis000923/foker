// The same visit to both applications. It uses only what a person sees, so it does not know which one it runs on.
import { writeFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const [url, out] = process.argv.slice(2);
const failures = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (error) => failures.push(error.message));
const dom = await JSDOM.fromURL(url, {
  runScripts: 'dangerously',
  resources: 'usable',
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse(window) {
    window.fetch = (path) => fetch(new URL(path, url));
  },
});
const { document } = dom.window;
const settle = () => new Promise((done) => setTimeout(done, 60));
const one = (selector) => document.querySelector(`#tasks ${selector}`);
const state = () => ({
  tasks: [...document.querySelectorAll('#tasks li')].map((li) => ({
    text: li.textContent.trim(),
    done: li.classList.contains('done'),
    checked: li.querySelector('input').checked,
  })),
  count: one('.count').textContent,
  error: one('.error').textContent,
  input: one('[name=title]').value,
});
const type = (value) => {
  const input = one('[name=title]');
  // The setter of the prototype is what a real key press goes through.
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
};
for (let i = 0; i < 100 && !document.querySelector('#tasks li'); i++) await settle();
const seen = { loaded: state() };
const act = async (name, action) => {
  action();
  await settle();
  seen[name] = state();
};
await act('empty title refused', () => one('form button').click());
await act('added', () => {
  type('  Comprar <papel>  ');
  one('form button').click();
});
await act('first finished', () => one('li input').click());
await act('only open', () => one('[data-filter=open]').click());
await act('all again', () => one('[data-filter=all]').click());
writeFileSync(out, `${JSON.stringify({ seen, failures }, null, 2)}\n`);
dom.window.close();
