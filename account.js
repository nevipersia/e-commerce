/* =============================================================
ACCOUNT, BAG, ORDERS, REVIEWS, TRADE-INS
Shared by every page that needs to know who's signed in or
what's in the bag. The data lives on the shop's server (app.py,
in SQLite); api.js has already fetched this visitor's share of
it into STATE. Reads here come from STATE; every change goes to
the server, which checks it and sends the new STATE back.

Two kinds of account:
  - the demo accounts, one click on the sign-in pop-up
  - accounts people create with Sign up, which have a password
   ============================================================= */

// The one mock account offered on the sign-in pop-up. The server has the
// same account (DEMO_ACCOUNTS in app.py); this copy fills in the tile.
const DEMO_ACCOUNT = {
    id: 'demo-juan',
    name: 'Juan dela Cruz',
    initials: 'JD',
    email: 'juan.delacruz@example.com'
};

// The shop's own demo account. Its top bar shows the Seller dashboard, and
// it's the only account that page lets in. The server checks the role on
// every staff-only request.
const DEMO_SELLER = {
    id: 'demo-seller',
    name: 'VenAudio Staff',
    initials: 'VS',
    email: 'staff@venaudio.example'
};

const DEMO_ACCOUNTS = [DEMO_ACCOUNT, DEMO_SELLER];

// 2390 -> "₱2,390.00". Every page loads this file, so this is the one copy.
const money = (n) => `₱${Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// This browser's own preferences (Sound on/off) still live in localStorage.
// It can throw (private windows, blocked site data) — a failure just means
// "nothing saved" instead of a broken page.
function readStore(key) {
    try {
        return JSON.parse(localStorage.getItem(key));
    } catch {
        return null;
    }
}

function writeStore(key, value) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(value));
    } catch {
        /* storage unavailable — carry on in memory */
    }
}

// A copy of something in STATE, so a page changing it doesn't change STATE
const copyOf = (value) => JSON.parse(JSON.stringify(value));

/* ---------- Accounts ---------- */

// Create an account, sign it in, and return its profile.
// Throws an Error with a message fit to show the visitor.
async function signUp({ firstName, lastName, email, phone, password }) {
    api('POST', '/api/signup', { firstName, lastName, email, phone, password });
    return currentAccount();
}

// Check an email and password; sign in and return the profile, or throw
async function signInWithPassword(email, password) {
    api('POST', '/api/signin', { email, password });
    return currentAccount();
}

// Only signed-up accounts can be edited — the demo accounts are shared
const canEdit = (account) => !!account && !DEMO_ACCOUNTS.some((d) => d.id === account.id);

// Change the signed-in account's name, email or phone. Throws an Error with
// a message fit to show if the email belongs to someone else.
function updateAccountDetails({ firstName, lastName, email, phone }) {
    api('PUT', '/api/account', { firstName, lastName, email, phone });
    return currentAccount();
}

// Remember a signed-up account's address so their next checkout fills itself in
function saveAccountAddress(address) {
    api('PUT', '/api/account/address', address);
}

/* ---------- Session ---------- */

// The signed-in account, or null for a guest
function currentAccount() {
    return STATE.account;
}

const isSeller = (account) => account?.role === 'seller';

// One click on a demo tile — the shopper demo unless told otherwise
function signIn(account = DEMO_ACCOUNT) {
    api('POST', '/api/signin/demo', { id: account.id });
    return currentAccount();
}

function signOut() {
    api('POST', '/api/signout');
}

/* ---------- Bag ----------
   One bag per browser, kept by the server. Each line:
   { key, title, artist, price, image, qty, productTitle, format, baseStock } */

function loadBag() {
    return Array.isArray(STATE.bag) ? copyOf(STATE.bag) : [];
}

// Which bag lines go to checkout. Every line is ticked until the shopper
// unticks it (`skip: true`); unticked ones stay in the bag after the order.
const isChosen = (item) => !item.skip;
const chosenOf = (bag) => bag.filter(isChosen);

// The tick box in front of a bag line, on Browse's drawer and on checkout
function buildPick(item, onChange) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'pick';
    box.checked = isChosen(item);
    box.setAttribute('aria-label', `Check out ${item.title}`);
    box.addEventListener('change', () => {
        if (box.checked) delete item.skip;
        else item.skip = true;
        onChange();
    });
    return box;
}

// Browse saves on every redraw, so only send it when it really changed
function saveBag(bag) {
    if (JSON.stringify(bag) === JSON.stringify(STATE.bag)) return;
    try {
        api('PUT', '/api/bag', { items: bag });
        STATE.bag = copyOf(bag);
    } catch {
        /* server down: the banner from api.js already says so */
    }
}

/* ---------- Orders ---------- */

// One account's past orders, newest first
function ordersOf(accountId) {
    return STATE.orders.filter((o) => o.accountId === accountId);
}

// Checkout, once payment worked: the server checks the crate against the
// shop, saves the order (for guests too, so the seller sees it), takes the
// stock, spends the credit, keeps the address if asked and takes the bought lines out of the bag.
// Returns { id, saved } — `saved` is false for a guest, who has no My orders.
// Throws an Error with a message fit to show.
function placeOrderOnServer(order, { customer, saveAddress }) {
    const reply = api('POST', '/api/orders', { order, customer, saveAddress: saveAddress || null });
    return { id: reply.id, saved: reply.saved };
}

// Every order the visitor may count, newest first. Staff get every
// customer's orders in full; everyone else just what was sold and when
// (About's best sellers).
function allOrders() {
    const orders = isSeller(currentAccount()) ? STATE.orders : STATE.sales;
    return [...orders].sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt));
}

const ORDER_STATUSES = ['processing', 'shipped', 'delivered'];

// The seller marks an order shipped or delivered; the server keeps the time
// so the shopper's My orders page can say when it happened
function setOrderStatus(accountId, orderId, status) {
    if (!ORDER_STATUSES.includes(status)) return;
    try {
        api('PATCH', `/api/orders/${encodeURIComponent(orderId)}`, { status });
    } catch (err) {
        alert(err.message);
    }
}

// Cancel an order. Shoppers can until it ships; staff until it's delivered,
// with a reason the shopper sees. The server puts the records back on the
// shelf and returns any store credit spent. Throws with a message to show.
function cancelOrder(orderId, reason = '') {
    api('POST', `/api/orders/${encodeURIComponent(orderId)}/cancel`, { reason });
}

const isCancelled = (order) => order.status === 'cancelled';

// Orders that count towards sales, best sellers and the Sold column
const countedOrders = (orders) => orders.filter((order) => !isCancelled(order));

// Which record an order line was: "title|format" when the order saved it,
// else "artist|shown name" (orders placed before that was kept). Used to
// count sales per record without mixing up formats.
const saleKey = (item) => (item.productTitle ? `${item.productTitle}|${item.format}` : `${item.artist}|${item.title}`);

/* ---------- Reviews ----------
   Written on My orders once an order is delivered, one per record per
   order; shown in the record's pop-up on Browse. Each review:
   { id, product, artist, name, rating, text, author, accountId, orderId, date }
   `product` is "title|format" (the same key catalogue.js uses); orders
   placed before it was saved only have the artist and shown name. */

const REVIEW_MAX = 500;   // characters

function allReviews() {
    return STATE.reviews;
}

// "title|format" when the order line says which record it was; older
// orders only have the artist and the shown name
const reviewProduct = (item) => (item.productTitle ? `${item.productTitle}|${item.format}` : '');

// Is review r about this order line? Same name on two formats (Gabriel
// vinyl and CD) must stay two reviews, so the record key wins when known.
const reviewMatches = (r, item) => (reviewProduct(item)
    ? r.product === reviewProduct(item)
    : r.artist === item.artist && r.name === item.title);

// This account's review of one record from one order, if written
function reviewFor(accountId, orderId, item) {
    return allReviews().find((r) => r.accountId === accountId && r.orderId === orderId
        && reviewMatches(r, item)) || null;
}

// Save (or replace) the signed-in account's review of a delivered record.
// Throws an Error with a message fit to show.
function saveReview(order, item, rating, text) {
    if (!currentAccount()) throw new Error('Sign in to write a review.');
    if (order.status !== 'delivered') throw new Error('You can review a record once it has arrived.');
    const stars = Math.round(Number(rating));
    if (!(stars >= 1 && stars <= 5)) throw new Error('Pick from one to five stars.');

    const { id } = api('POST', '/api/reviews', {
        orderId: order.id,
        item: { productTitle: item.productTitle, format: item.format, title: item.title, artist: item.artist },
        rating: stars,
        text: String(text || '').trim().slice(0, REVIEW_MAX)
    });
    return allReviews().find((r) => r.id === id);
}

// Every review of one record, newest first
function reviewsOf(key, artist, name) {
    return allReviews()
        .filter((r) => (r.product ? r.product === key : r.artist === artist && r.name === name))
        .sort((a, b) => new Date(b.date) - new Date(a.date));
}

// 4 -> "★★★★☆"
const starText = (rating) => {
    const n = Math.min(5, Math.max(0, Math.round(Number(rating)) || 0));   // hand-edited data can't break it
    return '★'.repeat(n) + '☆'.repeat(5 - n);
};

/* ---------- Trade-ins and store credit ----------
   Shoppers send a trade-in from Contact (photo, records, format,
   condition, copies). Staff accept it on the Seller dashboard, which
   adds store credit to the shopper's account; checkout can spend it.
   Each trade-in:
   { id, accountId, customer: {name, email}, records, format, condition,
     copies, photo, estimate, offer, status, sentAt, decidedAt }
   status: 'pending' -> 'accepted' (offer = credit given) or 'declined' */

// What a copy is worth in store credit, before its condition.
// Same figures as TRADE_VALUES / TRADE_CONDITIONS in app.py.
const TRADE_VALUES = { 'Vinyl LP': 400, 'CD': 150, 'Boxset': 600, 'Cassette': 100 };
const TRADE_CONDITIONS = { 'Mint': 1, 'Very Good': 0.6, 'Played to death': 0.15 };
const TRADE_MAX_COPIES = 20;

// Rough offer, rounded to the nearest ₱10. 0 until format and condition are picked.
function tradeEstimate(format, condition, copies) {
    const value = TRADE_VALUES[format];
    const factor = TRADE_CONDITIONS[condition];
    const n = Math.round(Number(copies));
    if (!value || !factor || !(n >= 1)) return 0;
    return Math.round((value * factor * Math.min(n, TRADE_MAX_COPIES)) / 10) * 10;
}

function allTradeIns() {
    return [...STATE.tradeins];
}

const tradeInsOf = (accountId) => allTradeIns()
    .filter((t) => t.accountId === accountId)
    .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));

// Send a new trade-in for the signed-in account. Throws an Error with a
// message fit to show (not signed in, server down, photo too big).
function sendTradeIn({ records, format, condition, copies, photo }) {
    if (!currentAccount()) throw new Error('Sign in first — the credit goes on your account.');
    const { id } = api('POST', '/api/tradeins', { records, format, condition, copies, photo });
    return STATE.tradeins.find((t) => t.id === id);
}

// Staff decide: accept with an offer (credited straight away) or decline.
// null when it was already decided (say, in another tab).
function decideTradeIn(id, accept, offer) {
    try {
        api('POST', `/api/tradeins/${encodeURIComponent(id)}/decision`,
            { accept, offer: accept ? Math.max(0, Math.round(Number(offer))) : null });
    } catch (err) {
        refreshState();
        if (!/already decided/i.test(err.message)) alert(err.message);
        return null;
    }
    return STATE.tradeins.find((t) => t.id === id) || null;
}

function creditOf(accountId) {
    return Number(STATE.credit[accountId]) || 0;
}

/* ---------- Small page helpers ---------- */

// An element with a class and text. What's shown is partly typed by
// shoppers, so it only ever goes in as textContent — never innerHTML.
// (orders.js, seller.js)
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

// Show a message in a form's error box and focus the field it's about
// (msgbox.js, profile.js)
function showError(box, message, field) {
    box.textContent = message;
    box.hidden = false;
    if (field) field.focus();
}

/* ---------- Pop-ups keep the keyboard inside ----------
   Every pop-up is marked aria-modal, so Tab shouldn't wander into the
   page behind it. Call from a keydown handler while the pop-up is open:
   Tab on the last control goes to the first, Shift+Tab on the first goes
   to the last. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
    'textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

function keepFocusIn(dialog, e) {
    if (e.key !== 'Tab') return;
    const items = [...dialog.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const inside = dialog.contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
    }
}

/* ---------- Top bar account chip ---------- */

// Fill a .account-chip element: the avatar and first name, linking to My
// account, when signed in; a "Sign in" link back to the landing page otherwise.
// My orders and Sign out live on the account page, which keeps the top bar
// short enough for a phone.
// `next` names the page to come back to after signing in (e.g. 'checkout').
function mountAccountChip(chip, next) {
    if (!chip) return;
    chip.innerHTML = '';

    const account = currentAccount();

    if (!account) {
        const link = document.createElement('a');
        link.href = next ? `index.html?signin&next=${next}` : 'index.html?signin';
        link.className = 'account-signin';
        link.textContent = 'Sign in';
        chip.appendChild(link);
        return;
    }

    const link = document.createElement('a');
    link.href = 'account.html';
    link.className = 'account-link';
    link.setAttribute('aria-label', `My account — signed in as ${account.name}`);
    if (location.pathname.endsWith('account.html')) link.setAttribute('aria-current', 'page');

    const avatar = document.createElement('span');
    avatar.className = 'account-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = account.initials;

    const name = document.createElement('span');
    name.className = 'account-name';
    name.setAttribute('aria-hidden', 'true');   // the link's label already says it
    name.textContent = `Hi, ${account.firstName}`;

    link.append(avatar, name);
    chip.appendChild(link);
}

// Staff get a "Dashboard" tab after Contact in the top bar's links.
// Shoppers never see it.
function mountDashboardTab() {
    const nav = document.querySelector('.topnav');
    if (!nav || !isSeller(currentAccount())) return;
    const tab = document.createElement('a');
    tab.href = 'seller.html';
    tab.textContent = 'Dashboard';
    if (location.pathname.endsWith('seller.html')) tab.setAttribute('aria-current', 'page');
    nav.appendChild(tab);
}

/* ---------- Back button ---------- */

// <a data-back href="browse.html">: go back to the page they came from on
// this site; if they arrived some other way (a typed address, a bookmark, a
// link from elsewhere), the href takes them to Browse instead.
document.addEventListener('click', (e) => {
    const back = e.target.closest('[data-back]');
    if (!back) return;
    const cameFromHere = document.referrer.startsWith(location.origin) && document.referrer !== location.href;
    if (cameFromHere && history.length > 1) {
        e.preventDefault();
        history.back();
    }
});

// Fill the account area on every page that has one — including About and
// Contact, which have no script of their own. `next` brings people back to
// this page after signing in.
const thisPage = location.pathname.split('/').pop().replace('.html', '') || 'browse';
mountAccountChip(document.getElementById('account-chip'), thisPage);
mountDashboardTab();

/* ---------- Bag count in the top bar ---------- */

// Browse keeps its own count (browse.js). Every other page shows a link to
// checkout with the saved bag's count, filled in here (and again by checkout
// once an order has taken some of the bag).
const bagLinkCount = document.querySelector('a.cart-button .cart-count');
function showBagCount() {
    if (!bagLinkCount) return;
    const count = loadBag().reduce((sum, item) => sum + item.qty, 0);
    bagLinkCount.textContent = count;
    bagLinkCount.closest('a').setAttribute('aria-label', `Bag, ${count} ${count === 1 ? 'item' : 'items'} — go to checkout`);
}
showBagCount();

/* ---------- Live updates (api.js) ----------
   Signed in or out, or made staff or not, in another tab or by staff:
   every page depends on who's signed in, so load it again. Otherwise
   keep the top bar's name and bag count up to date. */
const signedInAs = (account) => (account ? `${account.id}|${account.role}` : '');
const pageSignedInAs = signedInAs(currentAccount());

window.addEventListener('shop:state', (e) => {
    if (signedInAs(currentAccount()) !== pageSignedInAs) {
        location.reload();
        return;
    }
    const { changed } = e.detail;
    if (changed.includes('account')) mountAccountChip(document.getElementById('account-chip'), thisPage);
    if (changed.includes('bag')) showBagCount();
});
