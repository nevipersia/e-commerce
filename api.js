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
    if (reply.state) Object.assign(STATE, reply.state);
    return reply;
}

// Fetch STATE afresh, e.g. when the page comes back from the back/forward cache
function refreshState() {
    try {
        Object.assign(STATE, api('GET', '/api/state'));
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
