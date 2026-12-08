// The page in a real headless browser (Edge or Chrome, already installed):
// npm run test:browser
//
// It starts the real app on a free 127.0.0.1 port, with a temp database and a
// made-up TomTom, then clicks through the page the way a person would. The
// test setup is loaded first (--import), so nothing here can reach a live API
// or touch data/. Needs no packages: Node's own fetch and WebSocket talk to
// the browser over its DevTools protocol.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appDeps, createApp, listen, portOf } from '../../src/app.ts';
import { openDb } from '../../src/db.ts';
import { consoleLog } from '../../src/log.ts';
import type { FetchLike } from '../../src/upstream.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function findBrowser(): string {
  const candidates = [
    process.env.BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
  const found = candidates.find((c): c is string => Boolean(c) && existsSync(c as string));
  if (!found) throw new Error('No Edge or Chrome found. Set BROWSER to its path.');
  return found;
}

// A made-up geocoder. "Nowhere" matches nothing; "Markup" answers with an HTML
// tag and a script, which the page must show as plain text.
const fakeTomTom: FetchLike = async (url) => {
  const m = /^\/search\/2\/geocode\/(.*)\.json$/.exec(url.pathname);
  const address = decodeURIComponent(m?.[1] ?? '');
  await sleep(200);
  let freeform = `${address}, WA 98000 (test)`;
  if (address.includes('Markup')) freeform = '<img src=x id=pwn onerror="window.__pwned=1">Markup St';
  const body = address.includes('Nowhere') ? { results: [] } : { results: [{ position: { lat: 47.04, lon: -122.9 }, address: { freeformAddress: freeform } }] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

let failures = 0;
function check(ok: unknown, what: string) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
}

const work = mkdtempSync(path.join(tmpdir(), 'pretrip-browser-'));
const db = openDb(path.join(work, 'data', 'pretrip.db'));
const server = await listen(createApp(appDeps({ config: { tomtomKey: 'BROWSER-TEST-KEY', nwsUserAgent: undefined }, db, log: () => {}, fetch: fakeTomTom })), 0);
const pageUrl = `http://127.0.0.1:${portOf(server)}/`;
const profile = path.join(work, 'profile');
const browser = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });

try {
  // The browser writes the debugging port it picked into its profile.
  let debugPort = 0;
  for (let i = 0; i < 100 && !debugPort; i += 1) {
    try {
      debugPort = Number(readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {
      await sleep(100);
    }
  }
  if (!debugPort) throw new Error('the browser did not start');
  const target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let id = 0;
  const pending = new Map<number, (msg: any) => void>();
  const errors: string[] = [];
  const writes: { method: string; type: string | undefined }[] = [];
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(JSON.stringify(msg.params.args));
    else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text);
    else if (msg.method === 'Network.requestWillBeSent' && msg.params.request.method !== 'GET' && msg.params.request.url.includes('/api/')) {
      writes.push({ method: msg.params.request.method, type: msg.params.request.headers['Content-Type'] });
    }
  });
  const send = (method: string, params: object = {}) =>
    new Promise<any>((resolve) => {
      id += 1;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression: string): Promise<any> => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  const waitFor = async (expression: string, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await evaluate(expression)) return true;
      await sleep(50);
    }
    return false;
  };
  const status = "document.getElementById('add-status').textContent";
  const names = "[...document.querySelectorAll('.place-name')].map(e => e.textContent).join(',')";
  const add = (name: string, address: string) =>
    evaluate(`(() => {
      document.getElementById('place-name').value = ${JSON.stringify(name)};
      document.getElementById('place-address').value = ${JSON.stringify(address)};
      document.getElementById('add-button').click(); return true; })()`);
  const del = (name: string) => evaluate(`document.querySelector('[aria-label=${JSON.stringify(`Delete ${name}`)}]').click()`);

  for (const domain of ['Runtime', 'Log', 'Network', 'Page']) await send(`${domain}.enable`);
  await send('Page.navigate', { url: pageUrl });
  await waitFor("document.readyState === 'complete'");
  await sleep(300);

  check(await evaluate("document.getElementById('places-empty').hidden === false"), 'an empty list says so');
  check(await evaluate("document.getElementById('notes').textContent.includes('Weather not set up')"), 'a missing setting is named in a note');

  await add('Home', '100 Example St, Exampleville');
  check(await waitFor(`${status} === 'Looking up the address...'`, 1000), 'shows progress while TomTom is asked');
  check(await waitFor(`${status} === 'Saved Home: 100 Example St, Exampleville, WA 98000 (test).'`), 'a save shows the address TomTom matched');
  check(await evaluate(`${names} === 'Home'`), 'the saved place is listed');
  check(await evaluate("document.getElementById('place-name').value === '' && document.getElementById('place-address').value === ''"), 'the form is cleared after a save');
  check(await evaluate("!document.getElementById('add-button').disabled"), 'the button is usable again');

  await add('Work <b>x</b>', '1 Main St');
  check(await waitFor(`${status} === 'Use letters, numbers, spaces and simple punctuation in the name.'`), "a refused save shows the server's explanation");
  await add('home', '2 Main St');
  check(await waitFor(`${status}.startsWith('There is already a saved place with that name')`), 'a duplicate name is refused');
  await add('Gym', '1 Nowhere Ln');
  check(await waitFor(`${status}.startsWith('TomTom found no match')`), 'an address with no match is explained');
  check(await evaluate(`${names} === 'Home'`), 'nothing refused was listed');

  await add('Work', '200 Example Ave');
  check(await waitFor(`${names} === 'Home,Work'`), 'places are listed by name');

  await del('Work');
  check(await evaluate(`document.querySelector('[aria-label="Delete Work"]').textContent === 'Confirm delete'`), 'the first Delete click asks for confirmation');
  await sleep(300);
  check(await evaluate(`${names} === 'Home,Work'`), 'the first click deletes nothing');
  await del('Work');
  check(await waitFor(`${names} === 'Home' && ${status} === 'Deleted Work.'`), 'the second click deletes it');

  await add('Markup test', '1 Markup St');
  check(await waitFor(`${status}.startsWith('Saved Markup test')`), 'a place whose matched address holds markup is saved');
  await sleep(200);
  check(await evaluate("document.getElementById('pwn') === null && window.__pwned === undefined"), 'the markup never becomes an element, and its script never runs');
  check(await evaluate("[...document.querySelectorAll('.place-address')].some(e => e.textContent.startsWith('<img src=x id=pwn'))"), 'the markup is shown as plain text');

  await send('Page.reload');
  await sleep(300);
  check(await waitFor(`${names} === 'Home,Markup test'`), 'saved places are still listed after a reload');

  check(writes.length >= 6 && writes.every((w) => w.method === 'DELETE' || w.type === 'application/json'), 'every save is sent as JSON');
  // The browser logs each refused request (400, 409, 422) itself: expected.
  const unexpected = errors.filter((e) => !/status of (400|409|422)/.test(e));
  check(unexpected.length === 0, `no other console errors or exceptions${unexpected.length ? `: ${unexpected.join(' | ')}` : ''}`);
  ws.close();
} finally {
  browser.kill();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  db.close();
  await sleep(500);
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(failures === 0 ? 'browser: all checks passed' : `browser: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
