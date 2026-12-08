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

async function loadPlaces() {
  const error = el('places-error');
  try {
    const body = await api('/api/places');
    error.hidden = true;
    renderPlaces(Array.isArray(body?.places) ? body.places : []);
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
    }
  });
}

async function loadStatus() {
  try {
    const body = await api('/api/status');
    if (!body?.tomtom?.keySet) showNote('TomTom key not set: add TOMTOM_API_KEY to .env and restart, to look up addresses and routes.');
    if (!body?.nws?.userAgentSet) showNote('Weather not set up: add NWS_USER_AGENT to .env and restart.');
  } catch (err) {
    showNote(err instanceof Error ? err.message : String(err));
  }
}

setUpAddForm();
void loadStatus();
void loadPlaces();
