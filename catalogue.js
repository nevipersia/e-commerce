/* =============================================================
   CATALOGUE CHANGES
   The records in browse.html are the shop's base catalogue. The
   server's products table has the shop as it is now, laid on top:
     edits  — per record: its price now, the stock left, sold out, hidden
     added  — whole new records, with their picture as a data: URL
   On the Browse page these are applied to the grid before
   browse.js reads the cards, so filters, sorting and the bag all
   see the changed shop. Needs api.js (STATE) and account.js.
   ============================================================= */

// Title + format identifies a record — "Gabriel" exists on vinyl and on CD
const productKey = (title, format) => `${title}|${format}`;

// A copy, so a page changing it can't change STATE behind the server's back
function catalogueChanges() {
    return copyOf(STATE.catalogue);
}

// The seller's three changes. Each throws an Error fit to show.
// Change one record's price, stock, sold out or hidden flag
function editProduct(key, change) {
    api('PATCH', `/api/catalogue/${encodeURIComponent(key)}`, change);
}

// A new record from the dashboard's Add form
function addProduct(product) {
    api('POST', '/api/catalogue', product);
}

// Only records added on the dashboard can be removed
function removeProduct(key) {
    api('DELETE', `/api/catalogue/${encodeURIComponent(key)}`);
}

/* ---------- Stock ----------
   The server sends what's left of each record in edits[key].stock
   (it takes stock off as orders are placed, and the seller can change
   it). The card's data-stock is only a fallback. A record with nothing
   left is sold out on its own. */

// What's left: the saved count, else the starting stock. A record with no
// count at all (older data) never runs out.
function stockFrom(edit, startingStock) {
    if (edit && Number.isFinite(edit.stock)) return edit.stock;
    const start = startingStock === undefined || startingStock === '' ? NaN : Number(startingStock);
    return Number.isFinite(start) ? start : Infinity;
}

// The server takes stock off when an order is placed (place_order in app.py)
const stockLeft = (key, startingStock) => stockFrom(STATE.catalogue.edits[key], startingStock);

// Only pictures the dashboard made itself (resized into a data: URL) are
// trusted as an added record's image
const safeImage = (src) => (typeof src === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(src) ? src : '');

// Shrink a picture the visitor chose to a 600px JPEG data: URL, small
// enough to send to the server. Used for records the seller adds and
// for trade-in photos.
function resizeImage(file) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const scale = Math.min(1, 600 / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#fff';                    // transparent PNGs get a white background
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(img.src);
            resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = () => reject(new Error("That file doesn't look like a picture. Try a JPG or PNG."));
        img.src = URL.createObjectURL(file);
    });
}

// A pasted Spotify link -> "album/<id>" or "track/<id>", the form the
// cards keep in data-spotify. '' when nothing was pasted, null when it
// isn't a Spotify album or song link.
function spotifyRef(link) {
    const text = String(link || '').trim();
    if (!text) return '';
    const match = text.match(/^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(album|track)\/([A-Za-z0-9]{22})(?:[/?#]|$)/i);
    return match ? `${match[1].toLowerCase()}/${match[2]}` : null;
}

// A record card with the same markup as the ones written in browse.html.
// Everything typed by the seller goes in through textContent / dataset.
function buildCard(p) {
    const card = document.createElement('article');
    card.className = 'card';
    Object.assign(card.dataset, {
        format: p.format,
        price: p.price,
        title: p.title,
        artist: p.artist,
        label: p.label,
        desc: p.desc || '',
        tracks: p.tracks || '',
        stock: Number.isFinite(p.stock) ? p.stock : '',
        spotify: spotifyRef(`https://open.spotify.com/${p.spotify || ''}`) || ''
    });

    const art = document.createElement('div');
    art.className = 'art';
    const disc = document.createElement('span');
    disc.className = 'disc';
    disc.setAttribute('aria-hidden', 'true');
    const img = document.createElement('img');
    img.src = safeImage(p.image);
    img.alt = `${p.artist} — ${p.title}`;
    img.loading = 'lazy';
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = p.label;
    const view = document.createElement('button');
    view.type = 'button';
    view.className = 'view';
    view.textContent = 'View';
    art.append(disc, img, tag, view);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const artist = document.createElement('p');
    artist.className = 'artist';
    artist.textContent = p.artist;
    const title = document.createElement('h2');
    title.className = 'title';
    title.textContent = p.title;
    const buy = document.createElement('div');
    buy.className = 'buy';
    const price = document.createElement('p');
    price.className = 'price';
    price.textContent = money(p.price);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add';
    add.textContent = 'Add to crate';
    buy.append(price, add);
    meta.append(artist, title, buy);

    card.append(art, meta);
    return card;
}

// Sold out: a flag on the sleeve and an add button that can't be pressed
function markSoldOut(card) {
    card.classList.add('is-sold-out');
    let flag = card.querySelector('.flag');
    if (!flag) {
        flag = document.createElement('span');
        flag.className = 'flag';
        card.querySelector('.art').appendChild(flag);
    }
    flag.textContent = 'Sold out';
    const add = card.querySelector('.add');
    add.disabled = true;
    add.textContent = 'Sold out';
}

// Nearly gone: the sleeve's flag says how many are left
function markLowStock(card, left) {
    let flag = card.querySelector('.flag');
    if (!flag) {
        flag = document.createElement('span');
        flag.className = 'flag';
        card.querySelector('.art').appendChild(flag);
    }
    flag.classList.add('is-low');
    flag.textContent = `Only ${left} left`;
}

// Which records are hidden and which were added: if this changes, the grid
// needs building again (a reload), not just new prices and flags
function catalogueShape() {
    const { edits, added } = catalogueChanges();
    return JSON.stringify({
        hidden: Object.keys(edits).filter((key) => edits[key].hidden).sort(),
        added: added.map((p) => productKey(p.title, p.format)).sort()
    });
}
let shownShape = '';

// A card's price, stock left and sold-out / low-stock flag, from its edit.
// The card's own flag (Exclusive, Limited…) is remembered so it comes back
// when the record is in stock again.
function markCard(card, edit) {
    const flag = card.querySelector('.flag');
    if (!('flagText' in card.dataset)) card.dataset.flagText = flag ? flag.textContent : '';
    card.classList.remove('is-sold-out');
    if (flag && card.dataset.flagText) {
        flag.textContent = card.dataset.flagText;
        flag.classList.remove('is-low');
    } else if (flag) {
        flag.remove();
    }
    const add = card.querySelector('.add');
    add.disabled = false;
    add.textContent = 'Add to crate';

    if (Number.isFinite(edit.price)) {
        card.dataset.price = edit.price;
        card.querySelector('.price').textContent = money(edit.price);
    }
    // data-stock stays as written; data-left is what's left now
    const left = stockFrom(edit, card.dataset.stock);
    if (Number.isFinite(left)) card.dataset.left = left;
    else delete card.dataset.left;
    if (edit.soldOut || left <= 0) markSoldOut(card);
    else if (left <= 3) markLowStock(card, left);
}

// Turn the Browse grid into the shop as the seller has left it
function applyCatalogue(grid) {
    const { edits, added } = catalogueChanges();
    added.forEach((p) => grid.appendChild(buildCard(p)));

    grid.querySelectorAll('.card').forEach((card) => {
        const edit = edits[productKey(card.dataset.title, card.dataset.format)] || {};
        if (edit.hidden) card.remove();
        else markCard(card, edit);
    });
    shownShape = catalogueShape();
}

// The shop changed while the page was open (api.js): new prices, stock and
// flags on the cards already there. Returns false when records were hidden,
// shown again or added, which this can't do in place.
function refreshCatalogue(grid) {
    const { edits } = catalogueChanges();
    grid.querySelectorAll('.card').forEach((card) => {
        markCard(card, edits[productKey(card.dataset.title, card.dataset.format)] || {});
    });
    return catalogueShape() === shownShape;
}

const FORMAT_NAMES = { vinyl: 'vinyl', cd: 'CD', cassette: 'cassette', boxset: 'box set' };

// Bring a saved bag in line with the shop as the seller has left it:
// new prices, and records now hidden, sold out or removed taken out.
// Changes the array in place and returns a short note per change.
function reconcileBag(bag) {
    const { edits, added } = catalogueChanges();
    const notes = [];

    for (let i = bag.length - 1; i >= 0; i--) {
        const item = bag[i];
        if (!item.productTitle) continue;   // put in the bag before it remembered this

        const key = productKey(item.productTitle, item.format);
        const name = `${item.title} (${FORMAT_NAMES[item.format] || item.format})`;
        const edit = edits[key] || {};
        const gone = item.added && !added.some((p) => productKey(p.title, p.format) === key);
        const left = stockFrom(edit, item.baseStock);
        const soldOut = edit.soldOut || left <= 0;

        if (gone || edit.hidden || soldOut) {
            bag.splice(i, 1);
            notes.push(`${name} is ${soldOut && !gone && !edit.hidden ? 'sold out' : 'no longer in the shop'}, so it was taken out.`);
            continue;
        }
        if (Number.isFinite(edit.price) && edit.price !== item.price) {
            notes.push(`${name} is now ${money(edit.price)} (was ${money(item.price)}).`);
            item.price = edit.price;
        }
        if (item.qty > left) {
            notes.push(`Only ${left} of ${name} left, so your crate has ${left} now.`);
            item.qty = left;
        }
    }
    return notes.reverse();   // the loop ran backwards; give them in bag order
}

// On the Browse page, before browse.js reads the cards
const shopGrid = document.getElementById('grid');
if (shopGrid) applyCatalogue(shopGrid);
