// @ts-check
// The page's script. Everything from the server, including text that came from
// TomTom or the weather service, is shown with textContent, never as HTML.

/** @typedef {{ id: number, name: string, address: string, matchedAddress: string }} Place */

/** @param {string} id */
function el(id) {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found;
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Calls the API. Returns the parsed body, or throws an Error whose message is
 * the server's own explanation (or a plain one if the server can't be reached).
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
async function api(path, init) {
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error("Can't reach the pretrip server. Is it still running?");
  }
  if (res.status === 204) return null;
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: fall through to the generic message below.
  }
  if (!res.ok) {
    const message = body && typeof body.error === 'string' ? body.error : `The server answered ${res.status}.`;
    throw new Error(message);
  }
  return body;
}

/** @param {string} text */
function showNote(text) {
  el('notes').append(make('p', 'note', text));
}

// ---------------------------------------------------------------------------
// Saved places

/** @param {Place[]} places */
function renderPlaces(places) {
  const list = el('places-list');
  list.replaceChildren();
  el('places-empty').hidden = places.length > 0;
  for (const place of places) {
    const item = make('li', 'place');
    const text = make('div', 'place-text');
    text.append(make('span', 'place-name', place.name), make('span', 'place-address', place.matchedAddress));
    const remove = /** @type {HTMLButtonElement} */ (make('button', 'secondary', 'Delete'));
    remove.type = 'button';
    remove.setAttribute('aria-label', `Delete ${place.name}`);
    let armed = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let disarm;
    remove.addEventListener('click', async () => {
      // The first click asks, the second deletes.
      if (!armed) {
        armed = true;
        remove.textContent = 'Confirm delete';
        remove.classList.add('danger');
        disarm = setTimeout(() => {
          armed = false;
          remove.textContent = 'Delete';
          remove.classList.remove('danger');
        }, 5000);
        return;
      }
      clearTimeout(disarm);
      remove.disabled = true;
      try {
        await api(`/api/places/${encodeURIComponent(String(place.id))}`, { method: 'DELETE' });
        el('add-status').textContent = `Deleted ${place.name}.`;
        await loadPlaces();
      } catch (err) {
        remove.disabled = false;
        el('add-status').textContent = err instanceof Error ? err.message : String(err);
      }
    });
    item.append(text, remove);
    list.append(item);
  }
}

// ---------------------------------------------------------------------------
// Trip check

/**
 * Fills a place picker. A place the person picked stays picked while it is
 * saved; otherwise the picker shows the place at the fallback position. (A
 * picker with one option selects it by itself, which is not a choice.)
 * @param {HTMLSelectElement} select
 * @param {Place[]} places
 * @param {number} fallback index to pick when there is no choice yet
 */
function fillPicker(select, places, fallback) {
  const kept = select.dataset.chosen === 'true' ? select.value : '';
  select.replaceChildren();
  for (const place of places) {
    const option = /** @type {HTMLOptionElement} */ (make('option', undefined, place.name));
    option.value = String(place.id);
    select.append(option);
  }
  if (kept && places.some((p) => String(p.id) === kept)) select.value = kept;
  else {
    select.dataset.chosen = 'false';
    if (places[fallback]) select.value = String(places[fallback].id);
  }
}

/** @param {Place[]} places */
function renderTripPickers(places) {
  const enough = places.length >= 2;
  el('trip-form').hidden = !enough;
  el('trip-need-places').hidden = enough;
  if (!enough) el('trip-result').hidden = true;
  fillPicker(/** @type {HTMLSelectElement} */ (el('trip-from')), places, 0);
  fillPicker(/** @type {HTMLSelectElement} */ (el('trip-to')), places, 1);
}

/** @param {number} minutes */
function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} hr` : `${Math.floor(minutes / 60)} hr ${rest} min`;
}

/** @param {{ time: string, day: string, today: boolean }} when */
function moment(when) {
  return when.today ? when.time : `${when.time} (${when.day})`;
}

/**
 * One end's weather: where and when, then the conditions.
 * @param {any} wx
 */
function weatherItem(wx) {
  const where = wx.when === 'now' ? `${wx.place} now` : `${wx.place}, when you ${wx.when === 'leave' ? 'leave' : 'arrive'} at ${moment(wx)}`;
  let text = `${wx.temperatureF}\u00b0F`;
  text += wx.summary ? `, ${wx.summary}.` : '.';
  text += wx.rainChance === null ? ` Wind ${wx.windMph} mph.` : ` ${wx.rainChance}% chance of rain, wind ${wx.windMph} mph.`;
  const item = make('li', 'wx');
  item.append(make('span', 'wx-where', where), make('span', 'wx-text', text));
  return item;
}

/**
 * Shows the weather at both ends, or hides the list when there is none.
 * @param {any} weather
 */
function renderWeather(weather) {
  const list = el('trip-weather-list');
  list.replaceChildren();
  for (const wx of [weather?.start, weather?.end]) if (wx) list.append(weatherItem(wx));
  el('trip-weather').hidden = list.childElementCount === 0;
}

/**
 * One weather alert, in words: its name (from NWS, shown as text), the places
 * it covers, and when it starts and ends.
 * @param {any} alert
 * @returns {string}
 */
function alertText(alert) {
  const places = Array.isArray(alert.places) ? alert.places.join(' and ') : '';
  let text = `${alert.event} at ${places}`;
  if (alert.from) text += `, from ${moment(alert.from)}`;
  if (alert.until) text += `${alert.from ? '' : ','} until ${moment(alert.until)}`;
  return `${text}.`;
}

/**
 * Shows the weather alerts at both ends, worst first, or hides the list when
 * there are none (or none could be had: a note then says so).
 * @param {any} alerts
 */
function renderAlerts(alerts) {
  const list = el('trip-alerts-list');
  list.replaceChildren();
  const items = Array.isArray(alerts?.items) ? alerts.items : [];
  for (const alert of items) list.append(make('li', undefined, alertText(alert)));
  const more = typeof alerts?.more === 'number' ? alerts.more : 0;
  if (items.length > 0 && more > 0) list.append(make('li', undefined, `And ${more} more ${more === 1 ? 'alert' : 'alerts'}.`));
  el('trip-alerts').hidden = list.childElementCount === 0;
}

/**
 * One thing to wear or bring, in words. Only numbers and the saved place's
 * name come from the answer; the rest is fixed text.
 * @param {any} item
 * @returns {string | undefined}
 */
function wearText(item) {
  switch (item?.kind) {
    case 'frost':
      return `Frost: allow ${item.minutes} min to clear the windshield before you drive.`;
    case 'wind':
      return `Wind warning: ${item.windMph} mph at ${item.place}.`;
    case 'rain':
      return `Rain jacket or umbrella: ${item.rainChance}% chance of rain at ${item.place}.`;
    case 'jacket':
      return `Jacket: ${item.temperatureF}\u00b0F at ${item.place}.`;
    case 'water':
      return `Bring water: ${item.temperatureF}\u00b0F at ${item.place}.`;
    default:
      return undefined;
  }
}

/**
 * Shows what to wear or bring, or hides the list when there's no weather to
 * go on.
 * @param {any} wear
 */
function renderWear(wear) {
  const list = el('trip-wear-list');
  list.replaceChildren();
  if (Array.isArray(wear)) {
    for (const item of wear) {
      const text = wearText(item);
      if (text) list.append(make('li', undefined, text));
    }
    if (list.childElementCount === 0) list.append(make('li', undefined, 'Nothing extra to wear or bring.'));
  }
  el('trip-wear').hidden = !Array.isArray(wear);
}

/**
 * One incident along the route, in words: its kind, TomTom's own words for it
 * (shown as text), the streets, and the delay. "Road closed: Bridge closed,
 * Test Way to Demo Ave." or "Traffic jam: Backed up traffic, A St to B St,
 * adding about 4 min."
 * @param {any} incident
 * @returns {string}
 */
function incidentText(incident) {
  let text = String(incident.kind);
  if (incident.description && String(incident.description).toLowerCase() !== text.toLowerCase()) text += `: ${incident.description}`;
  const streets = incident.from && incident.to ? `${incident.from} to ${incident.to}` : (incident.from ?? incident.to ?? '');
  if (streets) text += `, ${streets}`;
  if (typeof incident.delayMinutes === 'number') text += `, adding about ${duration(incident.delayMinutes)}`;
  return `${text}.`;
}

/**
 * Shows the incidents along the route, worst first, or says there are none;
 * hides the list when none could be checked (a note then says why).
 * @param {any} incidents
 */
function renderIncidents(incidents) {
  const list = el('trip-incidents-list');
  list.replaceChildren();
  const items = Array.isArray(incidents?.items) ? incidents.items : [];
  for (const incident of items) list.append(make('li', undefined, incidentText(incident)));
  const more = typeof incidents?.more === 'number' ? incidents.more : 0;
  if (items.length > 0 && more > 0) list.append(make('li', undefined, `And ${more} more ${more === 1 ? 'incident' : 'incidents'}.`));
  if (Array.isArray(incidents?.items) && items.length === 0) list.append(make('li', undefined, 'No incidents along the route right now.'));
  el('trip-incidents').hidden = list.childElementCount === 0;
}

/**
 * Shows a trip answer. Every piece of text is set with textContent.
 * @param {any} trip
 */
function renderTrip(trip) {
  const details = el('trip-details');
  const notes = el('trip-notes');
  details.replaceChildren();
  notes.replaceChildren();
  /** @param {string} text */
  const detail = (text) => details.append(make('li', undefined, text));

  let headline = `No route from ${trip.from.name} to ${trip.to.name} right now.`;
  const leave = trip.leave;
  if (leave?.kind === 'leave-by') {
    headline = `Leave by ${moment(leave)}`;
  } else if (leave?.kind === 'leave-now') {
    if (!leave.arrival) headline = 'Leave now. Your leave-by time has passed.';
    else if (leave.lateMinutes > 0) headline = `Leave now. You'll arrive about ${leave.lateMinutes} min late, at ${leave.arrival.time}.`;
    else headline = `Leave now. You'll arrive about ${leave.arrival.time}, with ${leave.spareMinutes} min to spare.`;
  } else if (trip.now) {
    const frost = trip.now.extraMinutes > 0 ? `, plus ${trip.now.extraMinutes} min to clear frost` : '';
    headline = `${duration(trip.now.travelMinutes)} to ${trip.to.name}${frost}. Leave now to arrive about ${moment(trip.now.arrival)}.`;
  }
  el('trip-headline').textContent = headline;

  if (trip.arriveBy) {
    detail(`Arrive at ${trip.to.name} by ${moment(trip.arriveBy)}.`);
    if (leave?.kind === 'leave-by') {
      detail(`Expected drive then: ${duration(leave.travelMinutes)}.`);
      const frost = leave.extraMinutes > 0 ? ` and ${leave.extraMinutes} min to clear frost` : '';
      detail(`The leave-by time includes your ${trip.bufferMinutes} min buffer${frost}.`);
    } else if (leave?.kind === 'leave-now' && leave.arrival && leave.extraMinutes > 0) {
      detail(`That arrival counts ${leave.extraMinutes} min to clear frost first.`);
    }
  }
  if (trip.now) {
    detail(`Trip time now: ${duration(trip.now.travelMinutes)}, ${trip.now.miles} mi.`);
    if (trip.now.trafficMinutes !== null) {
      detail(trip.now.trafficMinutes > 0 ? `Traffic is adding ${duration(trip.now.trafficMinutes)}.` : 'No traffic delay right now.');
    }
    if (trip.arriveBy && leave?.kind === 'leave-by') {
      const frost = trip.now.extraMinutes > 0 ? `, after ${trip.now.extraMinutes} min clearing frost` : '';
      detail(`Leaving now would arrive about ${moment(trip.now.arrival)}${frost}.`);
    }
  }
  renderAlerts(trip.alerts);
  renderWeather(trip.weather);
  renderWear(trip.wear);
  renderIncidents(trip.incidents);
  for (const text of trip.notes) notes.append(make('p', 'note', text));
  el('trip-result').hidden = false;
}

function setUpTripForm() {
  const form = /** @type {HTMLFormElement} */ (el('trip-form'));
  const button = /** @type {HTMLButtonElement} */ (el('trip-button'));
  const status = el('trip-status');
  for (const id of ['trip-from', 'trip-to']) {
    const select = /** @type {HTMLSelectElement} */ (el(id));
    select.addEventListener('change', () => (select.dataset.chosen = 'true'));
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const query = new URLSearchParams({ from: String(data.get('from') ?? ''), to: String(data.get('to') ?? '') });
    const arriveBy = String(data.get('arriveBy') ?? '');
    if (arriveBy) query.set('arriveBy', arriveBy.slice(0, 5));
    button.disabled = true;
    status.textContent = 'Checking the route...';
    try {
      renderTrip(await api(`/api/trip?${query}`, { headers: { 'X-Pretrip': '1' } }));
      status.textContent = '';
    } catch (err) {
      el('trip-result').hidden = true;
      status.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      button.disabled = false;
      void refreshUsage();
    }
  });
}

async function loadPlaces() {
  const error = el('places-error');
  try {
    const body = await api('/api/places');
    error.hidden = true;
    const places = Array.isArray(body?.places) ? body.places : [];
    renderPlaces(places);
    renderTripPickers(places);
  } catch (err) {
    error.textContent = err instanceof Error ? err.message : String(err);
    error.hidden = false;
  }
}

function setUpAddForm() {
  const form = /** @type {HTMLFormElement} */ (el('add-place'));
  const button = /** @type {HTMLButtonElement} */ (el('add-button'));
  const status = el('add-status');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const name = String(data.get('name') ?? '').trim();
    const address = String(data.get('address') ?? '').trim();
    if (!name || !address) {
      status.textContent = 'Enter a name and an address.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Looking up the address...';
    try {
      const body = await api('/api/places', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, address }),
      });
      status.textContent = `Saved ${body.place.name}: ${body.place.matchedAddress}.`;
      form.reset();
      await loadPlaces();
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      button.disabled = false;
      void refreshUsage();
    }
  });
}

/**
 * True when the status says TomTom's daily count is used up.
 * @param {any} tomtom
 */
function atLimit(tomtom) {
  return typeof tomtom?.requestsToday === 'number' && typeof tomtom?.dailyLimit === 'number' && tomtom.requestsToday >= tomtom.dailyLimit && Boolean(tomtom.resetsAt);
}

/**
 * Shows the day's TomTom count under the page, or hides it with no key.
 * @param {any} status
 */
function renderUsage(status) {
  const line = el('usage');
  const tomtom = status?.tomtom;
  if (!tomtom?.keySet || typeof tomtom.requestsToday !== 'number' || typeof tomtom.dailyLimit !== 'number') {
    line.hidden = true;
    return;
  }
  let text = `TomTom requests today: ${tomtom.requestsToday.toLocaleString('en-US')} of ${tomtom.dailyLimit.toLocaleString('en-US')}.`;
  if (atLimit(tomtom)) text += ` The daily limit is reached until ${moment(tomtom.resetsAt)}.`;
  line.textContent = text;
  line.hidden = false;
}

// After a trip check or a save, the count has moved on. A failure here keeps
// the line as it was: the trip or the save already said what went wrong.
async function refreshUsage() {
  try {
    renderUsage(await api('/api/status'));
  } catch {
    // Nothing to add.
  }
}

async function loadStatus() {
  try {
    const body = await api('/api/status');
    if (!body?.tomtom?.keySet) showNote('TomTom key not set: add TOMTOM_API_KEY to .env and restart, to look up addresses and routes.');
    if (!body?.nws?.userAgentSet) showNote('Weather not set up: add NWS_USER_AGENT to .env and restart.');
    if (body?.tomtom?.keySet && atLimit(body.tomtom)) {
      showNote(`TomTom's daily limit for pretrip (${body.tomtom.dailyLimit.toLocaleString('en-US')} requests) is reached, so routes and address lookups are unavailable. Try again after ${moment(body.tomtom.resetsAt)}.`);
    }
    renderUsage(body);
  } catch (err) {
    showNote(err instanceof Error ? err.message : String(err));
  }
}

setUpAddForm();
setUpTripForm();
void loadStatus();
void loadPlaces();
