// The same visit in a real browser: real keys and clicks, and a picture of each state at three sizes, light and dark.
// It talks to the browser with its own protocol, so it needs no package. FOKER_DEMO_BROWSER is the program to run.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out] = process.argv.slice(2);
// What the page answers is written to `out`, so it only visits the copies that the demonstration serves here.
if (new URL(url).hostname !== '127.0.0.1') throw new Error(`not a page of this computer: ${url}`);
const profile = mkdtempSync(join(tmpdir(), 'foker-browser-'));
const temporary = join(profile, 'tmp');
mkdirSync(temporary);
const browser = spawn(
  process.env.FOKER_DEMO_BROWSER,
  [
    '--headless=new',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--disable-gpu',
    '--force-device-scale-factor=1',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  // Its own group, so that its helpers end with it.
  { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, TMPDIR: temporary } },
);
const closed = new Promise((done) => browser.once('exit', done));
try {
  const address = await new Promise((done, fail) => {
    let text = '';
    browser.once('error', fail);
    browser.once('exit', (code) => fail(new Error(`the browser ended with ${code}: ${text.slice(-400)}`)));
    browser.stderr.on('data', (chunk) => {
      text += chunk;
      const found = /DevTools listening on (ws:\S+)/.exec(text);
      if (found) done(found[1]);
    });
  });
  const targets = await (await fetch(`http://${new URL(address).host}/json/list`)).json();
  const socket = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.onopen = done;
    socket.onerror = () => fail(new Error('no connection with the browser'));
  });
  let last = 0;
  const waiting = new Map();
  const failures = [];
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === 'Runtime.exceptionThrown') failures.push(m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/favicon/.test(m.params.entry.url ?? ''))
      failures.push(m.params.entry.text);
    const answer = waiting.get(m.id);
    if (!answer) return;
    waiting.delete(m.id);
    if (m.error) answer.fail(new Error(m.error.message));
    else answer.done(m.result);
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waiting.set(++last, { done, fail });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.navigate', { url });
  for (let i = 0; i < 100 && !(await evaluate("!!document.querySelector('#tasks li')")); i++)
    await new Promise((done) => setTimeout(done, 50));

  const click = async (selector) => {
    // The selector goes as an argument: no code is made out of it.
    const { result: page } = await send('Runtime.evaluate', { expression: 'document' });
    const place = await send('Runtime.callFunctionOn', {
      objectId: page.objectId,
      functionDeclaration:
        'function (s) { const r = this.querySelector(s).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }',
      arguments: [{ value: selector }],
      returnByValue: true,
    });
    if (place.exceptionDetails) throw new Error(`cannot click ${selector}`);
    const [x, y] = place.result.value;
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  const key = async (name, text) => {
    const code = { Enter: 13, Tab: 9, ' ': 32 }[name];
    const params = { key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: code };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(text ? { text } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  };
  const seen = {};
  // Apart, because where the keyboard is after each action is a decision of its own.
  const focus = {};
  const look = async (name) => {
    // Two frames: what the last action changed is drawn. The caret blinks, so nothing keeps the focus in a picture.
    await evaluate('new Promise((d) => requestAnimationFrame(() => requestAnimationFrame(() => d(1))))');
    const state = await evaluate(`({
      text: document.body.innerText,
      checked: [...document.querySelectorAll('#tasks li input')].map((i) => i.checked),
      done: [...document.querySelectorAll('#tasks li')].map((i) => i.classList.contains('done')),
      input: document.querySelector('#tasks [name=title]').value,
    })`);
    focus[name] = await evaluate('document.activeElement?.name || document.activeElement?.tagName');
    await evaluate('document.activeElement?.blur()');
    const pictures = {};
    for (const width of [360, 768, 1440])
      for (const scheme of ['light', 'dark']) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        const bytes = Buffer.from(data, 'base64');
        pictures[`${width} ${scheme}`] = createHash('sha256').update(bytes).digest('hex');
        if (process.env.FOKER_DEMO_PICTURES)
          writeFileSync(join(process.env.FOKER_DEMO_PICTURES, `${name}-${width}-${scheme}.png`), bytes);
      }
    seen[name] = { ...state, pictures };
  };
  await look('loaded');
  await click('#tasks form button');
  await look('empty title refused');
  await click('#tasks [name=title]');
  await send('Input.insertText', { text: '  Comprar <papel>  ' });
  await key('Enter', '\r');
  await look('added with the keyboard');
  await click('#tasks li input');
  await look('first finished');
  await evaluate("document.querySelector('#tasks form button').focus()");
  await key('Tab');
  await key('Tab');
  await key(' ', ' ');
  await look('only open with the keyboard');
  await click('#tasks [data-filter=all]');
  await look('all again');
  writeFileSync(out, `${JSON.stringify({ seen, failures }, null, 2)}\n`);
  writeFileSync(out.replace(/\.json$/, '-focus.json'), `${JSON.stringify(focus, null, 2)}\n`);
  await send('Browser.close').catch(() => undefined);
} finally {
  if (browser.pid && process.platform !== 'win32') {
    try {
      process.kill(-browser.pid, 'SIGKILL');
    } catch {
      // The whole group already ended.
    }
  } else browser.kill();
  await closed;
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
