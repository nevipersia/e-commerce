/* =============================================================
   DATABASE PAGE (/list, staff only)
   Clicking a row swaps in just that row's panel instead of loading
   the whole page again, so the table keeps its place. The address bar
   still changes (Back and Forward work, and the address can be shared).
   Without this file every row is still a plain link that works.
   ============================================================= */

const dbTable = document.querySelector('.db-table');
let latestRequest = 0;      // only the newest click's answer gets shown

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

// Move the highlight to the row whose link is `href`
function markPicked(href) {
    const wanted = rowParam(href);
    const links = [...dbTable.querySelectorAll('tbody th a')];
    // No ?row= means the newest row, the first one shown
    const picked = links.find((a) => rowParam(a.href) === wanted) || (wanted ? null : links[0]);
    for (const a of links) {
        const on = a === picked;
        a.closest('tr').classList.toggle('is-picked', on);
        if (on) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
    }
}

async function showRow(href, { push }) {
    const request = ++latestRequest;
    try {
        const response = await fetch(href);
        // Signed out or no longer staff: let the browser show what the server says
        if (!response.ok || response.redirected) throw new Error(response.status);
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        if (request !== latestRequest) return;      // a newer click came in meanwhile

        const fresh = doc.querySelector('.db-panel');
        const panel = document.querySelector('.db-panel');
        if (fresh && panel) panel.replaceWith(fresh);
        else if (fresh) document.querySelector('.db-list').append(fresh);
        else if (panel) panel.remove();

        markPicked(href);
        if (push) history.pushState({ dbRow: true }, '', href);
    } catch {
        location.href = href;       // anything odd: just load the page
    }
}

if (dbTable) {
    dbTable.addEventListener('click', (event) => {
        // Clicks on the role dropdown and its Save button are theirs
        if (event.target.closest('.role-form')) return;
        // Ctrl/Cmd/Shift-click and middle-click still open a new tab or window
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const row = event.target.closest('tbody tr');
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
}
