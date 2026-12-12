/* =============================================================
   SELLER DASHBOARD
   For the staff demo account only. Four tabs, one shown at a time:
     - Overview: sales worked out from every customer's orders
     - Orders, where the seller marks each one shipped / delivered
     - Trade-ins, accepted (store credit) or declined
     - Products: price, sold out, shown or hidden in the shop,
       and Add a record, with its own cover picture

   The shop's base records are read from browse.html itself, and
   the seller's changes are saved on top through catalogue.js — so
   Browse and this page always agree. (Staff-only is enforced in
   the browser, which is fine for a demo but isn't real security.)
   ============================================================= */

const sellerArea = document.getElementById('seller');

const PAYMENT_NAMES = { cod: 'Cash on delivery', gcash: 'GCash', maya: 'Maya', card: 'Card', credit: 'Store credit' };
const STATUS_NAMES = { processing: 'Processing', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled' };
const FORMAT_LABELS = { vinyl: 'Vinyl LP', cd: 'CD', cassette: 'Cassette', boxset: 'Boxset' };

const shortDate = (iso) => new Date(iso).toLocaleDateString('en-PH', { day: 'numeric', month: 'short', year: 'numeric' });

/* =============================================================
   SALES OVERVIEW
   ============================================================= */

// Units and money per record across every order, keyed by saleKey()
// (account.js), so Gabriel on vinyl and on CD are counted apart
function salesByRecord(orders) {
    const totals = {};
    orders.forEach((order) => order.items.forEach((item) => {
        const key = saleKey(item);
        const format = item.format ? FORMAT_LABELS[item.format.replace(' signed', '')] : '';
        totals[key] = totals[key] || { title: item.title, artist: item.artist, format, units: 0, revenue: 0 };
        totals[key].units += item.qty;
        totals[key].revenue += item.qty * item.price;
    }));
    return totals;
}

function renderOverview(allOfThem) {
    const orders = countedOrders(allOfThem);    // cancelled orders don't count
    const revenue = orders.reduce((sum, o) => sum + o.total, 0);
    const units = orders.reduce((sum, o) => sum + o.items.reduce((s, i) => s + i.qty, 0), 0);
    const toShip = orders.filter((o) => (o.status || 'processing') === 'processing').length;

    const stats = [
        ['Revenue', money(revenue)],
        ['Orders', orders.length],
        ['Average order', orders.length ? money(revenue / orders.length) : '—'],
        ['Records sold', units],
        ['Waiting to ship', toShip]
    ];
    document.getElementById('seller-stats').replaceChildren(...stats.map(([label, value]) => {
        const card = el('div', 'seller-stat');
        card.append(el('p', 'seller-stat-label', label), el('p', 'seller-stat-value', String(value)));
        return card;
    }));

    const best = Object.values(salesByRecord(orders)).sort((a, b) => b.units - a.units).slice(0, 5);
    const list = document.getElementById('seller-best');
    list.replaceChildren(...best.map((r) => {
        const li = el('li');
        li.append(el('span', 'seller-best-name', `${r.title} — ${r.artist}${r.format ? ` (${r.format})` : ''}`),
                  el('span', 'seller-best-count', `${r.units} sold · ${money(r.revenue)}`));
        return li;
    }));
    if (!best.length) list.replaceChildren(el('li', 'seller-best-empty', 'Nothing sold yet.'));
}

/* =============================================================
   ORDERS
   ============================================================= */

// Every order the server sends carries the customer (guests: the name typed at checkout)
function customerOf(order) {
    return order.customer || { name: 'Unknown customer', email: '' };
}

function paymentLabel(payment) {
    const name = PAYMENT_NAMES[payment.method] || payment.method;
    return payment.last4 ? `${name} ····${payment.last4}` : name;
}

function renderOrders(orders) {
    const body = document.querySelector('#seller-orders tbody');
    document.getElementById('seller-orders-empty').hidden = orders.length > 0;
    document.getElementById('seller-orders').hidden = orders.length === 0;

    body.replaceChildren(...orders.map((order) => {
        const status = order.status || 'processing';
        const customer = customerOf(order);
        const tr = el('tr');

        const orderCell = el('td');
        orderCell.append(el('strong', null, order.id), el('span', 'seller-sub', shortDate(order.placedAt)));

        const customerCell = el('td');
        customerCell.append(el('span', null, customer.name), el('span', 'seller-sub', customer.email));

        const records = order.items.map((i) => `${i.qty} × ${i.title}`).join(', ');

        const statusCell = el('td', 'seller-status-cell');
        const badge = status === 'cancelled' ? 'is-cancelled' : `is-step-${ORDER_STATUSES.indexOf(status)}`;
        statusCell.appendChild(el('span', `order-status ${badge}`, STATUS_NAMES[status]));
        const next = { processing: 'shipped', shipped: 'delivered' }[status];
        if (next) {
            const button = el('button', 'seller-action', `Mark ${next}`);
            button.type = 'button';
            button.addEventListener('click', () => {
                setOrderStatus(order.accountId, order.id, next);
                renderSales();
            });
            statusCell.appendChild(button);
            // Until it's delivered, staff can cancel it
            const cancel = el('button', 'seller-action seller-cancel', 'Cancel');
            cancel.type = 'button';
            cancel.setAttribute('aria-label', `Cancel order ${order.id}`);
            cancel.addEventListener('click', () => askCancel(order, cancel));
            statusCell.appendChild(cancel);
        }
        if (status === 'cancelled') {
            tr.classList.add('is-cancelled');
            const who = order.cancelledBy === 'customer' ? 'by the customer' : 'by staff';
            statusCell.appendChild(el('span', 'seller-sub', `${who} · ${shortDate(order.cancelledAt)}`));
            if (order.cancelReason) statusCell.title = order.cancelReason;
        }

        tr.append(orderCell, customerCell, el('td', 'seller-records', records), el('td', null, money(order.total)),
                  el('td', null, paymentLabel(order.payment)), statusCell);
        return tr;
    }));
}

// Cancelling: a small dialog asks first, with a reason the customer sees
const cancelDialog = document.getElementById('cancel-dialog');
const cancelForm = document.getElementById('cancel-form');
const cancelError = document.getElementById('cancel-error');
let cancelling = null;          // { order, button } while the dialog is open

function askCancel(order, button) {
    cancelling = { order, button };
    document.getElementById('cancel-title').textContent = `Cancel order ${order.id}?`;
    const back = [order.credit ? `${money(order.credit)} store credit goes back to the customer` : '',
        ['card', 'gcash', 'maya'].includes(order.payment.method) ? 'the payment will need refunding' : '']
        .filter(Boolean).join(', and ');
    document.getElementById('cancel-what').textContent =
        `The records go back on the shelf${back ? `, ${back}` : ''}. The customer sees it on their My orders page. This can’t be undone.`;
    cancelForm.reset();
    cancelError.hidden = true;
    cancelDialog.showModal();
}

cancelForm.addEventListener('submit', (e) => {
    // The dialog's own Keep button closes it (method="dialog"); only Cancel order lands here
    if (e.submitter && e.submitter.value === 'keep') return;
    e.preventDefault();
    try {
        cancelOrder(cancelling.order.id, cancelForm.elements.reason.value);
    } catch (err) {
        cancelError.textContent = err.message;
        cancelError.hidden = false;
        return;
    }
    cancelDialog.close();
    renderSales();
});

// Closed any way (Keep, Esc, or after cancelling): focus back on the Cancel
// button pressed, or on the Orders tab once that row has no button any more
cancelDialog.addEventListener('close', () => {
    const button = cancelling && cancelling.button;
    (button && button.isConnected ? button : document.getElementById('tab-orders')).focus();
    cancelling = null;
});

/* =============================================================
   TRADE-INS
   ============================================================= */

// Waiting ones first, then the rest newest first
function renderTradeIns() {
    const list = document.getElementById('seller-tradeins');
    const tradeIns = allTradeIns().sort((a, b) =>
        (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || new Date(b.sentAt) - new Date(a.sentAt));
    document.getElementById('seller-tradeins-empty').hidden = tradeIns.length > 0;

    list.replaceChildren(...tradeIns.map((t) => {
        const li = el('li', `seller-tradein is-${t.status}`);

        const photo = el('img', 'seller-tradein-photo');
        photo.src = safeImage(t.photo);   // only pictures this site resized
        photo.alt = `Photo sent with ${t.id}`;

        const info = el('div', 'seller-tradein-info');
        info.append(
            el('p', 'seller-tradein-records', t.records),
            el('p', 'seller-sub', `${t.copies} × ${t.format} · ${t.condition}`),
            el('p', 'seller-sub', `${t.customer.name} · ${t.customer.email}`),
            el('p', 'seller-sub', `${t.id} · sent ${shortDate(t.sentAt)} · estimate ${money(t.estimate)}`)
        );

        const decide = el('div', 'seller-tradein-decide');
        if (t.status === 'pending') {
            const label = el('label', 'seller-offer');
            label.append(el('span', null, 'Offer (₱)'));
            const offer = el('input', 'seller-price');
            offer.type = 'number';
            offer.min = '0';
            offer.step = '10';
            offer.value = t.estimate;
            offer.setAttribute('aria-label', `Offer in store credit for ${t.id}`);
            label.append(offer);

            const accept = el('button', 'seller-action', 'Accept');
            accept.type = 'button';
            accept.addEventListener('click', () => {
                const value = Math.round(Number(offer.value));
                if (offer.value === '' || !Number.isFinite(value) || value < 0) {
                    document.getElementById('tradeins-status').textContent = 'Enter an offer of ₱0 or more.';
                    offer.focus();
                    return;
                }
                // null: already decided (say, in another tab) — nothing credited
                const done = decideTradeIn(t.id, true, value);
                document.getElementById('tradeins-status').textContent = done
                    ? `Accepted ${t.id}: ${money(value)} store credit added for ${t.customer.name}.`
                    : `${t.id} was already decided — nothing changed.`;
                renderTradeIns();
            });

            const decline = el('button', 'seller-action seller-remove', 'Decline');
            decline.type = 'button';
            decline.addEventListener('click', () => {
                const done = decideTradeIn(t.id, false);
                document.getElementById('tradeins-status').textContent = done
                    ? `Declined ${t.id}.`
                    : `${t.id} was already decided — nothing changed.`;
                renderTradeIns();
            });
            decide.append(label, accept, decline);
        } else {
            const text = t.status === 'accepted'
                ? `Accepted · ${money(t.offer)} credit`
                : 'Declined';
            decide.append(el('span', `seller-tradein-result is-${t.status}`, text),
                el('span', 'seller-sub', shortDate(t.decidedAt)));
        }

        li.append(photo, info, decide);
        return li;
    }));
}

function renderSales() {
    const orders = allOrders();
    renderOverview(orders);
    renderOrders(orders);
    renderTradeIns();
    renderProducts();   // the "Sold" column follows the orders too
    renderTabCounts(orders);
}

/* =============================================================
   TABS
   Overview, Orders, Trade-ins and Products, one at a time. The open
   tab is kept in the address (seller.html#orders), so a reload or a
   link opens the same tab, and Back goes to the tab before.
   ============================================================= */

const tabs = [...document.querySelectorAll('.seller-tabs [role="tab"]')];
const tabName = (tab) => tab.id.replace('tab-', '');

function showTab(name, { focus = false } = {}) {
    const chosen = tabs.find((tab) => tabName(tab) === name) || tabs[0];
    for (const tab of tabs) {
        const on = tab === chosen;
        tab.setAttribute('aria-selected', String(on));
        tab.tabIndex = on ? 0 : -1;     // Tab lands on the open one; arrows move between them
        document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
    }
    if (focus) chosen.focus();
}

// What's waiting, on the tab: orders to ship, trade-ins to decide
function renderTabCounts(orders) {
    const toShip = orders.filter((o) => (o.status || 'processing') === 'processing').length;
    const pending = allTradeIns().filter((t) => t.status === 'pending').length;
    for (const [id, count, what] of [['orders-count', toShip, 'to ship'], ['tradeins-count', pending, 'waiting']]) {
        const badge = document.getElementById(id);
        badge.hidden = count === 0;
        badge.textContent = count;
        badge.setAttribute('aria-label', `${count} ${what}`);
    }
}

tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
        if (tab.getAttribute('aria-selected') === 'true') return;
        history.pushState(null, '', `#${tabName(tab)}`);
        showTab(tabName(tab));
    });
    // Left / Right (and Home / End) move between tabs, as tab bars do
    tab.addEventListener('keydown', (event) => {
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        const next = tabs[(to + tabs.length) % tabs.length];
        history.replaceState(null, '', `#${tabName(next)}`);
        showTab(tabName(next), { focus: true });
    });
});

window.addEventListener('popstate', () => showTab(location.hash.slice(1)));
showTab(location.hash.slice(1));

/* =============================================================
   PRODUCTS
   ============================================================= */

let baseProducts = [];          // read from browse.html once
let baseProductsError = '';

// The records written into browse.html, as plain objects
async function loadBaseProducts() {
    try {
        const response = await fetch('browse.html');
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        baseProducts = [...doc.querySelectorAll('#grid .card')].map((card) => ({
            title: card.dataset.title,
            format: card.dataset.format,
            artist: card.dataset.artist,
            label: card.dataset.label,
            name: card.querySelector('.title').textContent.trim(),
            price: Number(card.dataset.price),
            stock: card.dataset.stock,
            image: card.querySelector('.art img').getAttribute('src'),
            added: false
        }));
    } catch {
        // fetch() can't read files opened straight from disk (file://)
        baseProductsError = 'Open the site through Live Server (http://localhost) to manage the original records.';
    }
}

// Every record with the seller's changes laid over it
function allProducts() {
    const { edits, added } = catalogueChanges();
    const addedProducts = added.map((p) => ({ ...p, name: p.title, added: true }));
    return [...baseProducts, ...addedProducts].map((p) => {
        const edit = edits[productKey(p.title, p.format)] || {};
        return {
            ...p,
            price: Number.isFinite(edit.price) ? edit.price : p.price,
            left: stockFrom(edit, p.stock),   // catalogue.js
            soldOut: !!edit.soldOut,
            hidden: !!edit.hidden
        };
    });
}

// Change one record's price / stock / sold out / hidden on the server.
// false (with the reason shown, and the table redrawn as it was) if it failed.
function saveEdit(product, change) {
    try {
        editProduct(productKey(product.title, product.format), change);   // catalogue.js
        return true;
    } catch (err) {
        renderProducts();
        productsStatus.textContent = `That change wasn't saved: ${err.message}`;
        return false;
    }
}

const productsStatus = document.getElementById('products-status');
const productsError = document.getElementById('products-error');

function renderProducts() {
    const body = document.querySelector('#seller-products tbody');
    const sold = salesByRecord(countedOrders(allOrders()));
    productsError.hidden = !baseProductsError;
    productsError.textContent = baseProductsError;

    body.replaceChildren(...allProducts().map((product) => {
        const tr = el('tr', product.hidden ? 'is-hidden-product' : '');

        // Picture, name, artist, format
        const recordCell = el('td', 'seller-record');
        const thumb = el('img', 'seller-thumb');
        thumb.src = product.added ? safeImage(product.image) : product.image;
        thumb.alt = '';
        const text = el('div');
        text.append(el('strong', null, product.name), el('span', 'seller-sub', `${product.artist} · ${product.label}`));
        recordCell.append(thumb, text);

        // Price — saved when the box is left or Enter is pressed
        const priceCell = el('td');
        const price = el('input', 'seller-price');
        price.type = 'number';
        price.min = '1';
        price.step = '1';
        price.value = product.price;
        price.setAttribute('aria-label', `Price of ${product.name}, ${product.label}`);
        price.addEventListener('change', () => {
            const value = Math.round(Number(price.value));
            if (!Number.isFinite(value) || value < 1) {
                price.value = product.price;
                productsStatus.textContent = "Prices must be at least ₱1 — that change wasn't saved.";
                return;
            }
            if (!saveEdit(product, { price: value })) return;
            productsStatus.textContent = `Saved: ${product.name} (${product.label}) is now ${money(value)}.`;
            renderProducts();
        });
        priceCell.appendChild(price);

        // Units sold, matched by the name the shopper saw in their bag
        const units = ((sold[productKey(product.title, product.format)] || { units: 0 }).units
            + (sold[`${product.artist}|${product.name}`] || { units: 0 }).units);   // + older orders

        // Stock left — checkout takes sales off it; at 0 it's sold out
        const stockCell = el('td');
        const stock = el('input', 'seller-price seller-stock');
        stock.type = 'number';
        stock.min = '0';
        stock.step = '1';
        stock.value = Number.isFinite(product.left) ? product.left : '';
        stock.placeholder = '—';
        stock.setAttribute('aria-label', `Copies in stock of ${product.name}, ${product.label}`);
        stock.addEventListener('change', () => {
            const value = Math.round(Number(stock.value));
            if (stock.value === '' || !Number.isFinite(value) || value < 0) {
                stock.value = Number.isFinite(product.left) ? product.left : '';
                productsStatus.textContent = "Stock must be 0 or more — that change wasn't saved.";
                return;
            }
            if (!saveEdit(product, { stock: value })) return;
            productsStatus.textContent = value === 0
                ? `${product.name} (${product.label}) is out of stock, so it shows as sold out.`
                : `Saved: ${value} of ${product.name} (${product.label}) in stock.`;
            renderProducts();
        });
        stockCell.appendChild(stock);

        const toggle = (label, checked, onChange) => {
            const cell = el('td');
            const box = el('input');
            box.type = 'checkbox';
            box.checked = checked;
            box.setAttribute('aria-label', `${label}: ${product.name}, ${product.label}`);
            box.addEventListener('change', () => onChange(box.checked));
            cell.appendChild(box);
            return cell;
        };

        // Ticked by hand, or automatically when the stock reaches 0
        const outOfStock = product.left <= 0;
        const soldOutCell = toggle('Sold out', product.soldOut || outOfStock, (on) => {
            if (!saveEdit(product, { soldOut: on })) return;
            productsStatus.textContent = `${product.name} is ${on ? 'now sold out' : 'back on sale'}.`;
            renderProducts();
        });
        if (outOfStock) {
            const box = soldOutCell.querySelector('input');
            box.disabled = true;
            box.title = 'Out of stock — add stock to put it back on sale';
        }
        const shownCell = toggle('Shown in the shop', !product.hidden, (on) => {
            if (!saveEdit(product, { hidden: !on })) return;
            productsStatus.textContent = `${product.name} is ${on ? 'back in the shop' : 'hidden from the shop'}.`;
            renderProducts();
        });

        // Only records added here can be removed; the originals can be hidden
        const removeCell = el('td');
        if (product.added) {
            const remove = el('button', 'seller-action seller-remove', 'Remove');
            remove.type = 'button';
            remove.addEventListener('click', () => {
                try {
                    removeProduct(productKey(product.title, product.format));   // catalogue.js
                } catch (err) {
                    productsStatus.textContent = `Couldn't remove it: ${err.message}`;
                    return;
                }
                productsStatus.textContent = `Removed ${product.name} from the shop.`;
                renderProducts();
            });
            removeCell.appendChild(remove);
        }

        tr.append(recordCell, priceCell, el('td', null, String(units)), stockCell, soldOutCell, shownCell, removeCell);
        return tr;
    }));
}

/* =============================================================
   ADD A RECORD
   ============================================================= */

const addForm = document.getElementById('add-form');
const addError = document.getElementById('add-error');
const addDone = document.getElementById('add-done');
const addPreview = document.getElementById('add-preview');


addForm.elements.image.addEventListener('change', async () => {
    const file = addForm.elements.image.files[0];
    addPreview.hidden = !file;
    if (!file) return;
    try {
        addPreview.src = await resizeImage(file);
    } catch {
        addPreview.hidden = true;
    }
});

function showAddError(message, field) {
    addError.textContent = message;
    addError.hidden = false;
    if (field) field.focus();
}

addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    addError.hidden = true;
    addDone.textContent = '';
    const f = addForm.elements;

    const title = f.title.value.trim();
    const artist = f.artist.value.trim();
    const price = Math.round(Number(f.price.value));
    const file = f.image.files[0];

    if (!title) return showAddError('Give the record a title.', f.title);
    if (!artist) return showAddError('Who is the artist?', f.artist);
    if (!Number.isFinite(price) || price < 1) return showAddError('Enter a price of at least ₱1.', f.price);
    const stock = Math.round(Number(f.stock.value));
    if (f.stock.value === '' || !Number.isFinite(stock) || stock < 0) return showAddError('How many copies are in stock? Enter 0 or more.', f.stock);
    if (!file) return showAddError('Choose a cover picture.', f.image);

    const spotify = spotifyRef(f.spotify.value);
    if (spotify === null) {
        return showAddError('That Spotify link isn’t an album or a song. In Spotify, use Share → Copy link.', f.spotify);
    }

    const format = f.signed.checked ? `${f.format.value} signed` : f.format.value;
    const label = (f.signed.checked ? 'Signed ' : '') + FORMAT_LABELS[f.format.value];

    if (allProducts().some((p) => productKey(p.title, p.format) === productKey(title, format))) {
        return showAddError(`There's already a ${label} called ${title}. Change its price in the table above instead.`, f.title);
    }

    let image;
    try {
        image = await resizeImage(file);
    } catch (err) {
        return showAddError(err.message, f.image);
    }

    const product = {
        title,
        artist,
        format,
        label,
        price,
        desc: f.desc.value.trim(),
        // one song per line -> "Song|Song|Song", as the shop's cards store them
        tracks: f.tracks.value.split('\n').map((t) => t.replace(/\|/g, '/').trim()).filter(Boolean).join('|'),
        spotify,
        stock,
        image
    };

    try {
        addProduct(product);   // catalogue.js
    } catch (err) {
        return showAddError(`Couldn't add it: ${err.message}`);
    }

    addForm.reset();
    addPreview.hidden = true;
    addDone.textContent = `Added ${title} (${label}) — it's in the shop now.`;
    renderProducts();
});

/* =============================================================
   FIRST DRAW
   ============================================================= */

// Staff only. Anyone else never sees the page: guests are sent to sign in
// (and come back here if they sign in as staff), shoppers back to the shop.
async function start() {
    const account = currentAccount();
    if (!isSeller(account)) {
        location.replace(account ? 'browse.html' : 'index.html?signin&next=seller');
        return;
    }
    document.getElementById('seller-main').hidden = false;
    sellerArea.hidden = false;

    await loadBaseProducts();
    renderSales();
}

start();

// Live updates (api.js): new orders and trade-ins, stock taken by sales,
// or another staff member's edits show up without a reload
// Only the parts that changed are drawn again, so the rest stays still
window.addEventListener('shop:state', (e) => {
    if (sellerArea.hidden) return;
    const { changed } = e.detail;
    if (changed.includes('orders')) {
        renderSales();              // orders feed the overview, the Sold column and the counts
        return;
    }
    if (changed.includes('tradeins') || changed.includes('credit')) renderTradeIns();
    if (changed.includes('catalogue')) renderProducts();
    if (changed.includes('tradeins')) renderTabCounts(allOrders());
});
