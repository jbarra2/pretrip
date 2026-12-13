// The page in a real headless browser (Edge or Chrome, already installed):
// npm run test:browser
//
// It starts the real app on a free 127.0.0.1 port, with a temp database, a
// made-up TomTom and a made-up NWS, then clicks through the page the way a
// person would. The
// test setup is loaded first (--import), so nothing here can reach a live API
// or touch data/. Needs no packages: Node's own fetch and WebSocket talk to
// the browser over its DevTools protocol.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appDeps, createApp, listen, portOf } from '../../src/app.ts';
import { openDb } from '../../src/db.ts';
import { placeStore } from '../../src/places.ts';
import { consoleLog } from '../../src/log.ts';
import type { FetchLike } from '../../src/upstream.ts';
import { alertProps, fakeNws, fakeRoutes, NOW } from '../helpers.ts';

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

// A made-up geocoder. Each address gets its own point, so a trip and the trip
// back are separate routes. "Nowhere" matches nothing; "Markup" answers with
// an HTML tag and a script, which the page must show as plain text.
// Routes come from the tests' made-up TomTom: 95 minutes for an arrive-by
// route, 72 (12 of them traffic) leaving now. failRoutes makes TomTom fail
// the routes leaving now, or every route.
// The server's clock: 11:00 AM in Los Angeles until a step moves it.
let clockMs = NOW.getTime();
const clock = () => new Date(clockMs);
const routes = fakeRoutes({ clock });
let failRoutes: 'none' | 'leave-now' | 'all' = 'none';
let geocoded = 0;
const fakeTomTom: FetchLike = async (url, init) => {
  if (url.pathname.startsWith('/routing/')) {
    if (failRoutes === 'all' || (failRoutes === 'leave-now' && !url.searchParams.has('arriveAt'))) {
      return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return routes(url, init);
  }
  const m = /^\/search\/2\/geocode\/(.*)\.json$/.exec(url.pathname);
  const address = decodeURIComponent(m?.[1] ?? '');
  await sleep(200);
  let freeform = `${address}, WA 98000 (test)`;
  if (address.includes('Markup')) freeform = '<img src=x id=pwn onerror="window.__pwned=1">Markup St';
  geocoded += 1;
  const position = { lat: 47 + geocoded / 100, lon: -122.9 };
  const body = address.includes('Nowhere') ? { results: [] } : { results: [{ position, address: { freeformAddress: freeform } }] };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

// The tests' made-up NWS: each hour is 30 degrees plus its UTC hour, "Mostly
// Cloudy", 20% chance of rain, wind 8 mph. weatherMode makes every forecast
// hold markup and a script, leave out the rain chance, fail, be 20 degrees
// (frost), be 60 degrees (nothing to wear or bring), be 90 degrees with a 60%
// chance of rain and 20 to 30 mph wind (stormy), be 60 degrees with a 60%
// chance of rain (rain only), or be 20 degrees only in the hour that holds
// the server's clock and 40 otherwise (freezing now), or the other way round
// from the next hour on (freezing later). Forecasts are kept for 45 minutes,
// so a step that changes the mode moves the clock on first.
let weatherMode: 'normal' | 'markup' | 'no-rain' | 'fail' | 'freezing' | 'mild' | 'stormy' | 'rain-only' | 'freezing-now' | 'freezing-later' = 'normal';
const rain60 = { probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 60 } };
// The active alerts the made-up NWS gives every point; a step sets them, and
// alerts are kept for 5 minutes, so it does so on a fresh clock or server.
let alertsNow: Record<string, unknown>[] = [];
// When set, every alerts request fails.
let alertsDown = false;
const forecasts = fakeNws({
  clock,
  alerts: () => alertsNow,
  hour: (start) => {
    const thisHour = Math.floor(clockMs / 3600_000) * 3600_000;
    if (weatherMode === 'freezing-now') return { temperature: start.getTime() === thisHour ? 20 : 40 };
    if (weatherMode === 'freezing-later') return { temperature: start.getTime() > thisHour ? 20 : 40 };
    if (weatherMode === 'markup') return { shortForecast: '<img src=x id=wxpwn onerror="window.__wxpwned=1">Sunny' };
    if (weatherMode === 'no-rain') return { probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: null } };
    if (weatherMode === 'freezing') return { temperature: 20 };
    if (weatherMode === 'mild') return { temperature: 60 };
    if (weatherMode === 'stormy') return { temperature: 90, windSpeed: '20 to 30 mph', ...rain60 };
    if (weatherMode === 'rain-only') return { temperature: 60, ...rain60 };
    return {};
  },
});
const fakeWeather: FetchLike = async (url, init) => {
  if (alertsDown && url.pathname.startsWith('/alerts/')) return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
  if (weatherMode === 'fail' && url.pathname.startsWith('/gridpoints/')) return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
  return forecasts(url, init);
};

let failures = 0;
function check(ok: unknown, what: string) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
}

const work = mkdtempSync(path.join(tmpdir(), 'pretrip-browser-'));
const db = openDb(path.join(work, 'data', 'pretrip.db'));
const mainDeps = appDeps({ config: { tomtomKey: 'BROWSER-TEST-KEY', nwsUserAgent: 'pretrip-browser-test (nobody@example.invalid)' }, db, log: () => {}, fetch: fakeTomTom, nwsFetch: fakeWeather, now: clock });
const server = await listen(createApp(mainDeps), 0);
const pageUrl = `http://127.0.0.1:${portOf(server)}/`;
// A second server with neither setting, for the notes that say so.
const bareDb = openDb(':memory:');
// Its daily limit is 0, so it is "at the limit" without a key: the page must
// still say only that the key is missing.
const bare = await listen(createApp(appDeps({ config: { tomtomKey: undefined, nwsUserAgent: undefined }, db: bareDb, log: () => {}, now: clock, tomtomDailyLimit: 0 })), 0);
// A third server with a 15 minute buffer, so the frost minutes (10) and the
// buffer can't be mistaken for each other on the page. Two made-up places.
const bufferDb = openDb(':memory:');
for (const [name, lat] of [['North', 47.01], ['South', 47.02]] as const) {
  placeStore(bufferDb).add({ name, address: `${name} Rd, Exampleville`, matchedAddress: `${name} Rd, Exampleville, WA 98000 (test)`, lat, lon: -122.9 }, NOW);
}
const buffered = await listen(
  createApp(appDeps({ config: { tomtomKey: 'BROWSER-TEST-KEY', nwsUserAgent: 'pretrip-browser-test (nobody@example.invalid)', bufferMinutes: 15 }, db: bufferDb, log: () => {}, fetch: fakeTomTom, nwsFetch: fakeWeather, now: clock })),
  0,
);
// A fourth server with the real daily limit of 2,000, used up just before the page opens.
const limitedDb = openDb(':memory:');
const limitedDeps = appDeps({ config: { tomtomKey: 'BROWSER-TEST-KEY', nwsUserAgent: 'pretrip-browser-test (nobody@example.invalid)' }, db: limitedDb, log: () => {}, fetch: fakeTomTom, nwsFetch: fakeWeather, now: clock });
const limited = await listen(createApp(limitedDeps), 0);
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
  // Paths whose response has been read in full, for waiting on one.
  const responseUrls = new Map<string, string>();
  const loaded = new Set<string>();
  // Every request's path, and how many /api/status requests have failed.
  const requestPaths = new Map<string, string>();
  let statusFailures = 0;
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.method === 'Network.requestWillBeSent') requestPaths.set(msg.params.requestId, new URL(msg.params.request.url).pathname);
    if (msg.method === 'Network.loadingFailed' && requestPaths.get(msg.params.requestId) === '/api/status') statusFailures += 1;
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(JSON.stringify(msg.params.args));
    else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text);
    else if (msg.method === 'Network.requestWillBeSent' && msg.params.request.method !== 'GET' && msg.params.request.url.includes('/api/')) {
      writes.push({ method: msg.params.request.method, type: msg.params.request.headers['Content-Type'] });
    } else if (msg.method === 'Network.responseReceived') responseUrls.set(msg.params.requestId, new URL(msg.params.response.url).pathname);
    else if (msg.method === 'Network.loadingFinished' && responseUrls.has(msg.params.requestId)) loaded.add(responseUrls.get(msg.params.requestId)!);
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
  await send('Page.navigate', { url: `http://127.0.0.1:${portOf(bare)}/` });
  await waitFor("document.readyState === 'complete'");
  check(await waitFor("document.getElementById('notes').textContent.includes('Weather not set up')"), 'a missing NWS setting is named in a note');
  check(await evaluate("document.getElementById('notes').textContent.includes('TomTom key not set')"), 'a missing TomTom key is named in a note');
  check(await evaluate("document.getElementById('usage').hidden"), 'with no TomTom key, there is no request count');
  check(await evaluate("!document.getElementById('notes').textContent.includes('daily limit')"), 'with no TomTom key, no daily-limit note either, whatever the count');

  loaded.clear();
  await send('Page.navigate', { url: pageUrl });
  await waitFor("document.readyState === 'complete'");
  // The setup notes come from /api/status: wait until it has been read, so
  // "no note" means the page decided there is none.
  for (let i = 0; i < 100 && !loaded.has('/api/status'); i += 1) await sleep(50);
  check(loaded.has('/api/status'), 'the page reads the setup status');
  await sleep(100);

  check(await evaluate("document.getElementById('places-empty').hidden === false"), 'an empty list says so');
  check(await evaluate("document.getElementById('notes').textContent === ''"), 'with both settings in place, no setup note shows');
  check(
    await waitFor("!document.getElementById('usage').hidden && document.getElementById('usage').textContent === 'TomTom requests today: 0 of 2,000.'"),
    "the page shows the day's TomTom count under everything",
  );
  check(await evaluate("document.getElementById('trip-form').hidden && !document.getElementById('trip-need-places').hidden"), 'with no places, the trip check asks for two');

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
  // That refused save still spent a TomTom request, and the count says so.
  const afterRefused = mainDeps.usage.today(clock());
  check(
    afterRefused > 0 && (await waitFor(`document.getElementById('usage').textContent === 'TomTom requests today: ${afterRefused} of 2,000.'`)),
    `after a refused save that asked TomTom, the count follows the server's (${afterRefused})`,
  );
  check(await evaluate(`${names} === 'Home'`), 'nothing refused was listed');

  await add('Work', '200 Example Ave');
  check(await waitFor(`${names} === 'Home,Work'`), 'places are listed by name');
  const afterSaves = mainDeps.usage.today(clock());
  check(
    afterSaves > 0 && (await waitFor(`document.getElementById('usage').textContent === 'TomTom requests today: ${afterSaves} of 2,000.'`)),
    `after a save, the count under the page follows the server's (${afterSaves})`,
  );

  // The trip check. The server's clock is fixed at 11:00 AM in Los Angeles.
  const headline = "document.getElementById('trip-headline').textContent";
  const tripStatus = "document.getElementById('trip-status').textContent";
  const tripNotes = "[...document.querySelectorAll('#trip-notes p')].map(e => e.textContent).join(' | ')";
  const weather = "[...document.querySelectorAll('#trip-weather-list li')].map(li => [...li.children].map(c => c.textContent).join(' / ')).join(' | ')";
  const conditions = (temp: number) => `${temp}\u00b0F, Mostly Cloudy. 20% chance of rain, wind 8 mph.`;
  const wearList = "[...document.querySelectorAll('#trip-wear-list li')].map(li => li.textContent).join(' | ')";
  const details = "document.getElementById('trip-details').textContent";
  const weatherIs = (...ends: [string, number][]) => waitFor(`${weather} === ${JSON.stringify(ends.map(([where, temp]) => `${where} / ${conditions(temp)}`).join(' | '))}`);
  const pick = (id: string, name: string) =>
    `document.getElementById('${id}').value = [...document.getElementById('${id}').options].find(o => o.textContent === ${JSON.stringify(name)}).value;`;
  const checkTrip = (arriveBy: string, from?: string, to?: string) =>
    evaluate(`(() => {
      ${from ? pick('trip-from', from) : ''}
      ${to ? pick('trip-to', to) : ''}
      document.getElementById('trip-headline').textContent = '';
      document.getElementById('trip-arrive').value = ${JSON.stringify(arriveBy)};
      document.getElementById('trip-button').click(); return true; })()`);
  check(
    await evaluate("!document.getElementById('trip-form').hidden && document.getElementById('trip-from').selectedOptions[0].textContent === 'Home' && document.getElementById('trip-to').selectedOptions[0].textContent === 'Work'"),
    'with two places, the trip check starts from the first to the second',
  );
  await checkTrip('');
  check(await waitFor(`${headline} === '1 hr 12 min to Work. Leave now to arrive about 12:12 PM.'`), 'with no arrive-by time, it shows the trip if you leave now');
  check(await evaluate("document.getElementById('trip-details').textContent.includes('Traffic is adding 12 min.')"), 'it says what traffic adds');
  // Every address looked up so far and one route: the count follows the server's.
  const counted = mainDeps.usage.today(clock());
  check(
    counted > 0 && (await waitFor(`document.getElementById('usage').textContent === 'TomTom requests today: ${counted} of 2,000.'`)),
    `after a trip check, the count under the page follows the server's (${counted})`,
  );
  check(await weatherIs(['Home now', 49], ['Work, when you arrive at 12:12 PM', 50]), 'leaving now, it shows the weather at the start now and at the destination on arrival');
  check(await evaluate("!document.getElementById('trip-weather').hidden && document.getElementById('weather-heading').textContent === 'Weather'"), 'the weather list has its heading');
  check(await evaluate(`${wearList} === 'Jacket: 49\u00b0F at Home.'`), 'below 50 degrees at the start, it says to wear a jacket, naming the place');
  check(await evaluate("!document.getElementById('trip-wear').hidden && document.getElementById('wear-heading').textContent === 'Wear or bring'"), 'the wear-or-bring list has its heading');
  // The status can't be read after a trip: the count line keeps what it said.
  const before = String(await evaluate("document.getElementById('usage').textContent"));
  const failedBefore = statusFailures;
  await send('Network.setBlockedURLs', { urls: ['*/api/status*'] });
  await checkTrip('09:15');
  check(await waitFor(`${headline}.startsWith('Leave by ')`), 'a trip check works while the status is out of reach');
  // Wait until the refresh has really failed, then give the page a full
  // second to (wrongly) do anything about it.
  for (let i = 0; i < 100 && statusFailures === failedBefore; i += 1) await sleep(50);
  check(statusFailures > failedBefore, 'the refresh after the trip did fail');
  await sleep(1000);
  check(
    mainDeps.usage.today(clock()) > counted && (await evaluate(`document.getElementById('usage').textContent === ${JSON.stringify(before)} && !document.getElementById('usage').hidden`)),
    'when the count cannot be refreshed, the line keeps its last text',
  );
  await send('Network.setBlockedURLs', { urls: [] });
  await checkTrip('17:30');
  check(await waitFor(`${headline} === 'Leave by 3:45 PM'`), 'with an arrive-by time, it shows when to leave');
  check(await evaluate(`${details}.includes('Expected drive then: 1 hr 35 min.') && ${details}.includes('The leave-by time includes your 10 min buffer.')`), 'it names the buffer as part of the leave-by time');
  check(await weatherIs(['Home, when you leave at 3:45 PM', 53], ['Work, when you arrive at 5:30 PM', 31]), 'with an arrive-by time, the weather is for when you leave and when you arrive');
  check(await evaluate(`${wearList} === 'Jacket: 31\u00b0F at Work.'`), 'the destination counts for a jacket too, and freezing there is not frost');
  check(
    await evaluate(`${details}.includes('Leaving now would arrive about 12:12 PM.') && !${details}.includes('frost')`),
    'with no frost, the leave-by details and the leaving-now arrival never mention it',
  );
  await checkTrip('12:00');
  check(await waitFor(`${headline} === "Leave now. You'll arrive about 12 min late, at 12:12 PM."`), 'past the leave-by time, it says leave now and how late');
  check(await evaluate(`!${details}.includes('frost')`), 'late with no frost, the details never mention it');
  await checkTrip('12:30');
  check(await waitFor(`${headline} === "Leave now. You'll arrive about 12:12 PM, with 18 min to spare."`), 'past the leave-by time but on time, it says how many minutes are spare');
  check(await evaluate(`!${details}.includes('frost')`), 'on time with no frost, the details never mention it');
  await checkTrip('08:30');
  check(await waitFor(`${headline} === 'Leave by 6:45 AM (Wed, Dec 9)'`), 'a leave-by time on another day names the day');
  check(await weatherIs(['Home, when you leave at 6:45 AM (Wed, Dec 9)', 44], ['Work, when you arrive at 8:30 AM (Wed, Dec 9)', 46]), "the weather's times name another day too");
  check(await evaluate(`${tripNotes} === ''`), 'with every source working, there are no notes');

  // TomTom failing: the page shows what it still has, and says what is missing.
  failRoutes = 'leave-now';
  await checkTrip('17:30', 'Work', 'Home');
  check(await waitFor(`${headline} === 'Leave by 3:45 PM'`), 'with no route leaving now, the leave-by time is still shown');
  check(await evaluate(`${tripNotes} === 'Traffic unavailable right now (TomTom: HTTP 500).'`), 'the missing traffic is explained in a note');
  await checkTrip('11:30', 'Work', 'Home');
  check(await waitFor(`${headline} === 'Leave now. Your leave-by time has passed.'`), 'past the leave-by time with no route leaving now, it still says leave now');
  failRoutes = 'all';
  await checkTrip('16:00', 'Work', 'Home');
  check(await waitFor(`${headline} === 'No route from Work to Home right now.'`), 'with no route at all, it says so');
  check(
    await evaluate(`${tripNotes} === 'Leave-by time unavailable right now (TomTom: HTTP 500). | Traffic unavailable right now (TomTom: HTTP 500).'`),
    'each missing part has its own note',
  );
  failRoutes = 'none';
  await checkTrip('17:30', 'Home', 'Work');
  check(await waitFor(`${headline} === 'Leave by 3:45 PM' && ${tripNotes} === ''`), 'the next check clears the old notes');

  await checkTrip('', 'Work');
  check(await waitFor(`${tripStatus} === 'Pick two different places.' && document.getElementById('trip-result').hidden`), "a refused check shows the server's explanation");
  await evaluate(pick('trip-from', 'Home'));

  await del('Work');
  check(await evaluate(`document.querySelector('[aria-label="Delete Work"]').textContent === 'Confirm delete'`), 'the first Delete click asks for confirmation');
  await sleep(300);
  check(await evaluate(`${names} === 'Home,Work'`), 'the first click deletes nothing');
  await del('Work');
  check(await waitFor(`${names} === 'Home' && ${status} === 'Deleted Work.'`), 'the second click deletes it');
  check(await evaluate("document.getElementById('trip-form').hidden && document.getElementById('trip-result').hidden"), 'with one place left, the trip check is put away');

  await add('Markup test', '1 Markup St');
  check(await waitFor(`${status}.startsWith('Saved Markup test')`), 'a place whose matched address holds markup is saved');
  await sleep(200);
  check(await evaluate("document.getElementById('pwn') === null && window.__pwned === undefined"), 'the markup never becomes an element, and its script never runs');
  check(await evaluate("[...document.querySelectorAll('.place-address')].some(e => e.textContent.startsWith('<img src=x id=pwn'))"), 'the markup is shown as plain text');

  await send('Page.reload');
  await sleep(300);
  check(await waitFor(`${names} === 'Home,Markup test'`), 'saved places are still listed after a reload');

  // Places the person picked for a trip stay picked when the list changes.
  // Left alone, the pickers would show the first and second places.
  await evaluate(`(() => {
    for (const [id, name] of [['trip-from', 'Markup test'], ['trip-to', 'Home']]) {
      const select = document.getElementById(id);
      select.value = [...select.options].find(o => o.textContent === name).value;
      select.dispatchEvent(new Event('change'));
    }
    return true; })()`);
  const picked = (from: string, to: string) =>
    evaluate(
      `document.getElementById('trip-from').selectedOptions[0]?.textContent === ${JSON.stringify(from)} && document.getElementById('trip-to').selectedOptions[0]?.textContent === ${JSON.stringify(to)}`,
    );
  await add('Zoo &amp Co', '3 Example St');
  check(await waitFor(`${names} === 'Home,Markup test,Zoo &amp Co'`), 'a third place is listed, with its name as typed');
  check(await picked('Markup test', 'Home'), 'the places picked for a trip stay picked when a place is added');

  // A picked place that is deleted is no longer a choice: that picker goes
  // back to the first place, and follows the list from then on.
  await del('Markup test');
  await sleep(300);
  await del('Markup test');
  check(await waitFor(`${names} === 'Home,Zoo &amp Co'`), 'the picked place is deleted');
  check(await picked('Home', 'Home'), 'a deleted pick falls back to the first place, and the other pick stays');
  await add('Aardvark', '4 Example St');
  check(await waitFor(`${names} === 'Aardvark,Home,Zoo &amp Co'`), 'a place is added after the delete');
  check(await picked('Aardvark', 'Home'), 'after its pick was deleted, the picker follows the list again');

  // A place name that looks like HTML is shown as typed in the trip answer.
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === '1 hr 12 min to Zoo &amp Co. Leave now to arrive about 12:12 PM.'`), 'a place name in the trip headline is text, never HTML');

  // Forecast text from NWS that holds markup and a script is shown as text.
  weatherMode = 'markup';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === '1 hr 12 min to Zoo &amp Co. Leave now to arrive about 12:57 PM.'`), 'a later check is answered');
  check(await waitFor("[...document.querySelectorAll('.wx-text')].some(e => e.textContent.startsWith('50\u00b0F, <img src=x id=wxpwn'))"), 'forecast text holding markup is shown as plain text');
  // (Its inline script could never run anyway: the page's CSP blocks inline
  // handlers. The element check is what shows the text stayed text.)
  check(await evaluate("document.getElementById('wxpwn') === null"), 'the forecast markup never becomes an element');

  // NWS failing: the trip is still shown, the weather list is put away, and
  // a note says what is missing.
  weatherMode = 'fail';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === '1 hr 12 min to Zoo &amp Co. Leave now to arrive about 1:42 PM.'`), 'with the weather failing, the trip is still shown');
  check(await evaluate("document.getElementById('trip-weather').hidden && document.getElementById('trip-weather-list').childElementCount === 0"), 'with no weather, the weather list is put away');
  check(await evaluate("document.getElementById('trip-wear').hidden && document.getElementById('trip-wear-list').childElementCount === 0"), 'with no weather, the wear-or-bring list is put away too');
  check(
    await evaluate(`${tripNotes} === 'Weather at Home unavailable right now (NWS: HTTP 500). | Weather at Zoo &amp Co unavailable right now (NWS: HTTP 500).'`),
    'the missing weather is explained in a note for each end',
  );
  weatherMode = 'normal';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor(`!document.getElementById('trip-weather').hidden && ${tripNotes} === ''`), 'when the weather is back, so is the list, and the note is gone');

  // A forecast with no rain chance says nothing about rain.
  weatherMode = 'no-rain';
  clockMs += 45 * 60_000;
  // Alerts too, on this fresh clock: shown first, as text, naming both places.
  // Given the milder one first, so the list has to sort them.
  alertsNow = [alertProps({ id: 'flood', event: 'Flood Watch <b>x</b>', severity: 'Moderate', onset: '2026-12-08T22:00:00-08:00', ends: '2026-12-09T04:00:00-08:00' }), alertProps(), alertProps({ id: 'fog', event: 'Dense Fog Advisory', severity: 'Minor', onset: null, ends: null, expires: null })];
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor("document.querySelector('.wx-text')?.textContent === '52\u00b0F, Mostly Cloudy. Wind 8 mph.'"), 'with no rain chance, the weather gives the wind alone');
  const alertsList = "[...document.querySelectorAll('#trip-alerts-list li')].map((li) => li.textContent).join(' | ')";
  check(
    await waitFor(`${alertsList} === 'Winter Storm Warning at Home and Zoo &amp Co, until 6:00 AM (Wed, Dec 9). | Flood Watch <b>x</b> at Home and Zoo &amp Co, from 10:00 PM until 4:00 AM (Wed, Dec 9). | Dense Fog Advisory at Home and Zoo &amp Co.'`),
    'weather alerts are listed worst first, naming both places, with when each starts and ends',
  );
  check(
    await evaluate("!document.getElementById('trip-alerts').hidden && document.getElementById('alerts-heading').textContent === 'Weather alerts' && document.getElementById('trip-alerts').nextElementSibling.id === 'trip-weather' && document.querySelector('#trip-alerts-list b') === null"),
    'the alerts come before the weather, under their heading, and an alert name holding markup stays text',
  );
  alertsNow = [];

  // Freezing where you start: 10 minutes to clear the windshield, in every
  // time that includes them. The clock is now 2:45 PM.
  weatherMode = 'freezing';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Zoo &amp Co', 'Home');
  check(await waitFor(`${headline} === '1 hr 12 min to Home, plus 10 min to clear frost. Leave now to arrive about 4:07 PM.'`), 'leaving now in frost, the headline counts the minutes to clear it');
  check(
    await evaluate(`${wearList} === 'Frost: allow 10 min to clear the windshield before you drive. | Jacket: 20\u00b0F at Zoo &amp Co.'`),
    'frost comes first in the wear-or-bring list, then the jacket, naming the place as typed',
  );
  await checkTrip('18:30', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === 'Leave by 4:35 PM'`), 'frost moves the leave-by time 10 minutes earlier');
  check(await evaluate(`${details}.includes('The leave-by time includes your 10 min buffer and 10 min to clear frost.')`), 'the details say the leave-by time includes the frost minutes');
  check(await evaluate(`${details}.includes('Leaving now would arrive about 4:07 PM, after 10 min clearing frost.')`), 'the leaving-now arrival says it counts frost too');
  await checkTrip('15:30', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === "Leave now. You'll arrive about 37 min late, at 4:07 PM."`), 'late in frost, the arrival counts the minutes to clear it');
  check(await evaluate(`${details}.includes('That arrival counts 10 min to clear frost first.')`), 'and the details say so');
  // Late in frost with no route leaving now, there's no arrival to count it in.
  failRoutes = 'leave-now';
  await checkTrip('15:30', 'Aardvark', 'Home');
  check(await waitFor(`${headline} === 'Leave now. Your leave-by time has passed.'`), 'late in frost with no route leaving now, it still says leave now');
  check(await evaluate(`!${details}.includes('frost') && ${wearList}.startsWith('Frost: ')`), 'no time mentions frost when there is no arrival, but the list still does');
  failRoutes = 'none';

  // Mild at both ends: nothing to wear or bring, and the list says so.
  weatherMode = 'mild';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${wearList} === 'Nothing extra to wear or bring.' && !document.getElementById('trip-wear').hidden`), 'with mild weather, the list is shown and says there is nothing extra');
  check(await evaluate(`!${headline}.includes('frost') && !${details}.includes('frost')`), 'leaving now with no frost, no time mentions it');
  await checkTrip('18:30', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === 'Leave by 4:45 PM'`), 'with no frost, the leave-by time has only the buffer');
  check(await evaluate(`${details}.includes('The leave-by time includes your 10 min buffer.') && !${details}.includes('frost')`), 'with an arrive-by time and no frost, no time mentions it');

  // Hot, wet and windy at both ends: wind, rain and water, each naming where
  // you start, and nothing else.
  weatherMode = 'stormy';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Home', 'Zoo &amp Co');
  check(
    await waitFor(`${wearList} === 'Wind warning: 30 mph at Home. | Rain jacket or umbrella: 60% chance of rain at Home. | Bring water: 90\\u00b0F at Home.'`),
    'wind, rain and heat each get their line, in order, with the top of the wind range',
  );
  // Rain alone: one line, and never "nothing extra".
  weatherMode = 'rain-only';
  clockMs += 45 * 60_000;
  await checkTrip('', 'Zoo &amp Co', 'Home');
  check(await waitFor(`${wearList} === 'Rain jacket or umbrella: 60% chance of rain at Zoo &amp Co.'`), 'rain alone is one line, and the list does not say nothing extra');

  // Freezing now but not when you'd leave (5:45 PM, leaving by 6:45): only
  // the leaving-now arrival counts frost.
  weatherMode = 'freezing-now';
  clockMs += 45 * 60_000;
  await checkTrip('20:30', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === 'Leave by 6:45 PM'`), 'freezing only now, the leave-by time has only the buffer');
  check(
    await evaluate(`${details}.includes('The leave-by time includes your 10 min buffer.') && ${details}.includes('Leaving now would arrive about 7:07 PM, after 10 min clearing frost.')`),
    'freezing only now, only the leaving-now arrival mentions frost',
  );
  // Freezing when you'd leave but not now (6:30 PM, leaving by 7:35): only
  // the leave-by time counts frost.
  weatherMode = 'freezing-later';
  clockMs += 45 * 60_000;
  await checkTrip('21:30', 'Home', 'Zoo &amp Co');
  check(await waitFor(`${headline} === 'Leave by 7:35 PM'`), 'freezing only later, frost moves the leave-by time');
  check(
    await evaluate(`${details}.includes('The leave-by time includes your 10 min buffer and 10 min to clear frost.') && ${details}.includes('Leaving now would arrive about 7:42 PM.')`),
    'freezing only later, only the leave-by time mentions frost',
  );

  // A 15 minute buffer with frost: every time names the 10 frost minutes and
  // the 15 minute buffer apart. Still 6:30 PM; every hour freezing.
  weatherMode = 'freezing';
  // Seven alerts on this server: six are listed, and the last line counts the rest.
  alertsNow = ['Blizzard Warning', 'Winter Storm Warning', 'Wind Advisory', 'Flood Watch', 'Frost Advisory', 'Dense Fog Advisory', 'Special Weather Statement'].map((event, i) => alertProps({ id: `a${i}`, event }));
  await send('Page.navigate', { url: `http://127.0.0.1:${portOf(buffered)}/` });
  await waitFor("document.readyState === 'complete' && document.querySelectorAll('#trip-from option').length > 1");
  await checkTrip('', 'North', 'South');
  check(await waitFor(`${headline} === '1 hr 12 min to South, plus 10 min to clear frost. Leave now to arrive about 7:52 PM.'`), 'with a 15 minute buffer, the headline counts the 10 frost minutes');
  check(
    await evaluate("document.querySelectorAll('#trip-alerts-list li').length === 7 && document.querySelector('#trip-alerts-list li:last-child').textContent === 'And 1 more alert.'"),
    'more than six alerts: six are listed and the rest are counted',
  );
  alertsNow = [];
  await checkTrip('22:30', 'North', 'South');
  check(await waitFor(`${headline} === 'Leave by 8:30 PM'`), 'with a 15 minute buffer, frost still takes 10 minutes off the leave-by time');
  check(
    await evaluate(`${details}.includes('The leave-by time includes your 15 min buffer and 10 min to clear frost.') && ${details}.includes('Leaving now would arrive about 7:52 PM, after 10 min clearing frost.')`),
    'the buffer and the frost minutes are each named with their own number',
  );
  await checkTrip('19:30', 'North', 'South');
  check(await waitFor(`${headline} === "Leave now. You'll arrive about 22 min late, at 7:52 PM."`), 'late with a 15 minute buffer, the arrival counts the 10 frost minutes');
  check(await evaluate(`${details}.includes('That arrival counts 10 min to clear frost first.')`), 'and the details name the 10 frost minutes, not the buffer');

  // Alerts down at both ends (6 minutes on, past the 5 the alerts are kept):
  // the trip still shows, the list from before is cleared and put away, and
  // the notes say which alerts are missing.
  alertsDown = true;
  clockMs += 6 * 60_000;
  await checkTrip('', 'North', 'South');
  check(await waitFor(`${headline}.startsWith('1 hr 12 min to South')`), 'with alerts down at both ends, the trip is still shown');
  check(await evaluate("document.getElementById('trip-alerts').hidden && document.getElementById('trip-alerts-list').childElementCount === 0"), 'and the alerts list from before is cleared and put away');
  check(
    await evaluate(`${tripNotes} === 'Weather alerts at North unavailable right now (NWS: HTTP 500). | Weather alerts at South unavailable right now (NWS: HTTP 500).'`),
    'a note says which alerts are missing',
  );
  alertsDown = false;
  // Eight alerts, 6 minutes on again: six listed, the rest counted in the plural.
  alertsNow = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((x, i) => alertProps({ id: `b${i}`, event: `Test Alert ${x}` }));
  clockMs += 6 * 60_000;
  await checkTrip('', 'North', 'South');
  check(await waitFor("document.querySelector('#trip-alerts-list li:last-child')?.textContent === 'And 2 more alerts.'"), 'more than one left over is counted in the plural');
  alertsNow = [];

  // The daily limit, on a server with the real limit of 2,000. Each case sets
  // the clock itself and opens the page afresh.
  const openLimited = async () => {
    loaded.clear();
    await send('Page.navigate', { url: `http://127.0.0.1:${portOf(limited)}/` });
    await waitFor("document.readyState === 'complete'");
    for (let i = 0; i < 100 && !loaded.has('/api/status'); i += 1) await sleep(50);
    await sleep(100);
  };
  const notesText = "document.getElementById('notes').textContent";
  const usageText = "document.getElementById('usage').textContent";
  // 11:00 AM: one request left, so no note yet.
  clockMs = NOW.getTime();
  for (let i = 0; i < 1999; i += 1) limitedDeps.usage.reserve(clock());
  await openLimited();
  check(await evaluate(`${notesText} === '' && ${usageText} === 'TomTom requests today: 1,999 of 2,000.'`), 'one request below the limit, there is no limit note');
  // Used up in the morning: it starts again at 4:00 PM today, named as Pacific time.
  limitedDeps.usage.reserve(clock());
  await openLimited();
  check(
    await waitFor(`${notesText} === "TomTom's daily limit for pretrip (2,000 requests) is reached, so routes and address lookups are unavailable. Try again after 4:00 PM PST."`),
    'with the daily limit used up, the page says so as it opens, and when to try again',
  );
  check(await evaluate(`${usageText} === 'TomTom requests today: 2,000 of 2,000. The daily limit is reached until 4:00 PM PST.'`), 'and the count under the page says the limit is reached');
  // Used up at 6:30 PM, past midnight UTC: it starts again at 4:00 PM tomorrow.
  clockMs = new Date('2026-12-09T02:30:00Z').getTime();
  for (let i = 0; i < 2000; i += 1) limitedDeps.usage.reserve(clock());
  await openLimited();
  check(
    await waitFor(`${notesText} === "TomTom's daily limit for pretrip (2,000 requests) is reached, so routes and address lookups are unavailable. Try again after 4:00 PM PST (Wed, Dec 9)."`),
    'used up in the evening, the note names tomorrow',
  );
  check(await evaluate(`${usageText} === 'TomTom requests today: 2,000 of 2,000. The daily limit is reached until 4:00 PM PST (Wed, Dec 9).'`), 'and so does the count under the page');

  check(writes.length >= 6 && writes.every((w) => w.method === 'DELETE' || w.type === 'application/json'), 'every save is sent as JSON');
  // The browser logs each refused request (400, 409, 422) itself, and the
  // status request blocked on purpose: expected.
  const unexpected = errors.filter((e) => !/status of (400|409|422)|ERR_BLOCKED_BY_CLIENT/.test(e));
  check(unexpected.length === 0, `no other console errors or exceptions${unexpected.length ? `: ${unexpected.join(' | ')}` : ''}`);
  ws.close();
} finally {
  browser.kill();
  for (const s of [server, bare, buffered, limited]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  db.close();
  bareDb.close();
  bufferDb.close();
  limitedDb.close();
  await sleep(500);
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(failures === 0 ? 'browser: all checks passed' : `browser: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
