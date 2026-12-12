/* =============================================================
   DATABASE PAGE (/list, staff only)
   - Clicking a row swaps in just that row's panel instead of loading
     the whole page again, so the table keeps its place. The address bar
     still changes (Back and Forward work, and the address can be shared).
   - Every 10 seconds, while the tab is in view, the page is fetched
     again and swapped in if anything changed: new rows, counts and the
     panel appear without a reload, keeping your place.
   Without this file every row is still a plain link that works.
   Needs api.js (isTyping).
   ============================================================= */

const dbList = document.querySelector('.db-list');
let latestRequest = 0;      // goes up with each row picked: only the newest click's answer is shown
let shownHtml = dbList ? dbList.innerHTML : '';

// The row a /list address picks: its ?row=, or none (the newest row)
function rowParam(href) {
    return new URL(href, location.href).searchParams.get('row');
}

// Everything but ?row= — if this differs, it's another table, search or page
function viewOf(href) {
    const url = new URL(href, location.href);
    url.searchParams.delete('row');
    return url.pathname + url.search;
}

async function fetchList(href) {
    const response = await fetch(href);
    // Signed out or no longer staff: let the browser show what the server says
    if (!response.ok || response.redirected) throw new Error(response.status);
    return new DOMParser().parseFromString(await response.text(), 'text/html');
}

// Move the highlight to the row whose link is `href`
function markPicked(href) {
    const wanted = rowParam(href);
    const links = [...dbList.querySelectorAll('.db-table tbody th a')];
    // No ?row= means the newest row, the first one shown
    const picked = links.find((a) => rowParam(a.href) === wanted) || (wanted ? null : links[0]);
    for (const a of links) {
        const on = a === picked;
        a.closest('tr').classList.toggle('is-picked', on);
        if (on) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
    }
}

/* ---------- Picking a row ---------- */

async function showRow(href, { push }) {
    const request = ++latestRequest;
    try {
        const doc = await fetchList(href);
        if (request !== latestRequest) return;      // a newer click came in meanwhile

        const fresh = doc.querySelector('.db-panel');
        const panel = dbList.querySelector('.db-panel');
        if (fresh && panel) panel.replaceWith(fresh);
        else if (fresh) dbList.append(fresh);
        else if (panel) panel.remove();

        markPicked(href);
        if (push) history.pushState({ dbRow: true }, '', href);
    } catch {
        location.href = href;       // anything odd: just load the page
    }
}

/* ---------- Live updates ---------- */

// A role picked in a dropdown but not saved yet, or a search typed but not
// sent: swapping the page in now would throw that away
function unsavedChoice() {
    const roleChanged = [...dbList.querySelectorAll('.role-form select')].some((select) =>
        [...select.options].some((option) => option.selected !== option.defaultSelected));
    const search = dbList.querySelector('.db-search input[type="search"]');
    return roleChanged || (search && search.value !== search.defaultValue);
}

async function refreshList() {
    if (document.hidden || isTyping() || unsavedChoice()) return;
    const href = location.href;
    const clicksBefore = latestRequest;
    let doc;
    try {
        doc = await fetchList(href);
    } catch {
        return;         // the server is restarting, or the wifi blinked: try again next time
    }
    const fresh = doc.querySelector('.db-list');
    // A row was picked meanwhile: its answer wins, this one is already old
    if (latestRequest !== clicksBefore || location.href !== href || !fresh) return;
    if (isTyping() || unsavedChoice() || fresh.innerHTML === shownHtml) return;

    // Keep the place: sideways scroll of the table, the panel's own scroll,
    // and the row link the keyboard was on
    const scrollLeft = dbList.querySelector('.db-scroll')?.scrollLeft || 0;
    const panelTop = dbList.querySelector('.db-panel')?.scrollTop || 0;
    const focused = dbList.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;

    dbList.innerHTML = fresh.innerHTML;
    shownHtml = dbList.innerHTML;

    const scroller = dbList.querySelector('.db-scroll');
    if (scroller) scroller.scrollLeft = scrollLeft;
    const panel = dbList.querySelector('.db-panel');
    if (panel) panel.scrollTop = panelTop;
    if (focused) [...dbList.querySelectorAll('a')].find((a) => a.getAttribute('href') === focused)?.focus();
}

/* ---------- Wiring ---------- */

if (dbList) {
    // On the list itself (not the table), so it still works after a live update
    dbList.addEventListener('click', (event) => {
        if (!event.target.closest('.db-table tbody')) return;
        // Clicks on the role dropdown and its Save button are theirs
        if (event.target.closest('.role-form')) return;
        // Ctrl/Cmd/Shift-click and middle-click still open a new tab or window
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const row = event.target.closest('tr');
        const link = row && row.querySelector('th a');
        if (!link) return;
        event.preventDefault();
        if (row.classList.contains('is-picked')) return;    // already showing
        showRow(link.href, { push: true });
    });

    // Back and Forward between rows of the same view swap the panel too;
    // anything else (another table, search or page) loads normally
    let shownView = viewOf(location.href);
    window.addEventListener('popstate', () => {
        if (viewOf(location.href) !== shownView) {
            location.reload();
            return;
        }
        showRow(location.href, { push: false });
    });
    window.addEventListener('pageshow', () => { shownView = viewOf(location.href); });

    setInterval(refreshList, 10000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshList(); });
}
