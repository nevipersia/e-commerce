/* =============================================================
   TALKING TO THE SERVER
   Loaded first on every page. The shop's data lives on the Flask
   server (app.py, SQLite); this file fetches what the page needs
   into STATE before any other script runs, and sends changes.

   Requests are synchronous on purpose: the page scripts were written
   against localStorage, which answers at once, and the server is on
   this computer, so a request takes a few milliseconds. That keeps
   every "save, then redraw" in the page scripts working unchanged.
   ============================================================= */

// Everything the server lets this visitor see (see state() in app.py)
const STATE = {
    account: null, bag: [], orders: [], sales: [], reviews: [], tradeins: [], credit: {},
    catalogue: { edits: {}, added: [] }
};
let serverOnline = false;
let stateVersion = 0;           // goes up each time a reply refreshes STATE

// Send one request; returns the JSON reply. Throws an Error whose message
// is fit to show the visitor. A reply carrying `state` refreshes STATE.
function api(method, path, data) {
    const xhr = new XMLHttpRequest();
    try {
        xhr.open(method, path, false);
        xhr.setRequestHeader('Accept', 'application/json');
        if (data !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(data === undefined ? null : JSON.stringify(data));
    } catch {
        throw new Error("Can't reach the shop's server. Is app.py running?");
    }

    let reply = null;
    try {
        reply = JSON.parse(xhr.responseText);
    } catch {
        /* not JSON: an HTML error page, or a server that isn't ours */
    }
    if (xhr.status < 200 || xhr.status >= 300 || reply === null) {
        throw new Error(reply && reply.error ? reply.error
            : "Can't reach the shop's server. Is app.py running?");
    }
    if (reply.state) {
        Object.assign(STATE, reply.state);
        stateVersion++;
    }
    return reply;
}

// Fetch STATE afresh, e.g. when the page comes back from the back/forward cache
function refreshState() {
    try {
        Object.assign(STATE, api('GET', '/api/state'));
        stateVersion++;
        serverOnline = true;
    } catch {
        serverOnline = false;
    }
    return serverOnline;
}

// Without the server nothing can be saved, so say so on every page
if (!refreshState()) {
    document.addEventListener('DOMContentLoaded', () => {
        const note = document.createElement('p');
        note.className = 'server-offline';
        note.setAttribute('role', 'alert');
        note.textContent = "The shop's server isn't running, so nothing can be saved. "
            + 'Start it with ".venv\\Scripts\\python app.py" and open http://localhost:5000.';
        document.body.prepend(note);
    });
}

// Back from the back/forward cache: another page may have changed things
window.addEventListener('pageshow', (e) => { if (e.persisted) refreshState(); });

/* ---------- Live updates ----------
   Every 10 seconds, while the tab is in view, ask the server for STATE
   again. If anything changed (a new order, a trade-in decided, a price
   edited in another tab or by another person), STATE is updated and a
   'shop:state' event tells the page which parts changed:
       window.addEventListener('shop:state', (e) => e.detail.changed)
   — e.g. ['orders', 'catalogue']. Each page redraws what it shows.
   Nothing is checked while the visitor is typing in a field, so a
   redraw never wipes out what they're entering. */

const LIVE_EVERY_MS = 10000;

function isTyping() {
    const field = document.activeElement;
    if (!field) return false;
    if (field.isContentEditable) return true;
    return field.matches('input, textarea, select')
        && !field.matches('[type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="file"]');
}

async function checkForChanges() {
    if (document.hidden || isTyping()) return;
    const versionBefore = stateVersion;
    let fresh;
    try {
        const response = await fetch('/api/state', { headers: { Accept: 'application/json' } });
        if (!response.ok) return;
        fresh = await response.json();
    } catch {
        return;         // the server is restarting, or the wifi blinked: try again next time
    }
    // A change of the visitor's own landed meanwhile and is newer; or they started typing
    if (stateVersion !== versionBefore || isTyping()) return;

    const changed = Object.keys(fresh).filter((key) => JSON.stringify(fresh[key]) !== JSON.stringify(STATE[key]));
    if (!changed.length) return;
    Object.assign(STATE, fresh);
    stateVersion++;
    window.dispatchEvent(new CustomEvent('shop:state', { detail: { changed } }));
}

if (serverOnline) {
    setInterval(checkForChanges, LIVE_EVERY_MS);
    // Back to this tab: catch up straight away instead of waiting
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForChanges(); });
}
