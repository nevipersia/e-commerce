"""VenAudio's server: serves the shop's pages and keeps its data in SQLite.

Run it with:   python app.py      then open http://localhost:5000

Laid out like the CoffeeShop-WebApp: first the functions that save to and
read from the database (the .db files in db/, next to this file), then the tables,
then the Flask app and its routes.

The pages are plain HTML, CSS and JS. Every page loads api.js, which asks
GET /api/state for everything that page may show; each change goes to its
own /api/ route, which checks it, saves it and sends the new state back.
"""

import csv
import io
import json
import re
import secrets
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path

from flask import Flask, Response, abort, jsonify, redirect, render_template, request, send_from_directory, session
from werkzeug.security import check_password_hash, generate_password_hash

ROOT = Path(__file__).resolve().parent

# The database is split into one file per part of the shop, all in db/.
# Full paths, so they're always these files, whichever folder VS Code
# (or a terminal) happens to start app.py from.
DB_DIR = ROOT / "db"
DB_FILES = {
    "accounts": DB_DIR / "accounts.db",   # accounts
    "products": DB_DIR / "products.db",   # products
    "orders":   DB_DIR / "orders.db",     # bags, orders, order_items
    "reviews":  DB_DIR / "reviews.db",    # reviews
    "tradeins": DB_DIR / "tradeins.db",   # tradeins
}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def short_id(prefix):
    return f"{prefix}-{secrets.token_hex(3).upper()}"


# ================================================================ talking to the database
# The CoffeeShop's connect / cursor / execute / commit steps, written once.

def connect():
    """Open all the database files as one. accounts.db is opened first and the
    others are attached to it, so a query can use tables from any file, and a
    save that changes several files (like placing an order) still happens all
    at once or not at all."""
    con = sqlite3.connect(DB_FILES["accounts"])
    for name, path in DB_FILES.items():
        if name != "accounts":
            con.execute(f"ATTACH DATABASE ? AS {name};", (str(path),))
    return con


def query(sql, params=()):
    """Run a SELECT and return its rows. Each row reads like a dict: row["email"]."""
    con = connect()
    con.row_factory = sqlite3.Row
    cur = con.cursor()
    cur.execute(sql, params)
    rows = cur.fetchall()
    con.close()
    return rows


def query_one(sql, params=()):
    """The first row of a SELECT, or None."""
    rows = query(sql, params)
    return rows[0] if rows else None


def run(*statements):
    """Run one or more changes, each an (sql, params) pair, and save them together,
    so they either all happen or none do. Returns how many rows the last one changed."""
    con = connect()
    cur = con.cursor()
    for sql, params in statements:
        cur.execute(sql, params)
    con.commit()
    con.close()
    return cur.rowcount


# ================================================================ accounts

def get_account(account_id):
    return query_one("SELECT * FROM accounts WHERE id = ?;", (account_id,))


def get_account_by_email(email):
    return query_one("SELECT * FROM accounts WHERE email = ? COLLATE NOCASE;", (email,))


def save_account(account):
    run(("INSERT INTO accounts(id, first_name, last_name, email, phone, password_hash, created_at)"
         " VALUES(?,?,?,?,?,?,?);",
         (account["id"], account["first_name"], account["last_name"], account["email"],
          account["phone"], account["password_hash"], now())))


def update_account_details(account_id, details):
    run(("UPDATE accounts SET first_name = ?, last_name = ?, email = ?, phone = ? WHERE id = ?;",
         (details["first_name"], details["last_name"], details["email"], details["phone"], account_id)))


def set_account_role(account_id, role):
    run(("UPDATE accounts SET role = ? WHERE id = ?;", (role, account_id)))


def save_account_address(account_id, address):
    run(("UPDATE accounts SET address = ? WHERE id = ?;", (json.dumps(address), account_id)))


def get_credits():
    """Every account's store credit: { account id: pesos }."""
    return {row["id"]: row["credit"] for row in query("SELECT id, credit FROM accounts;")}


# ================================================================ bags

def get_bag(visitor):
    row = query_one("SELECT items FROM bags WHERE visitor = ?;", (visitor,))
    return json.loads(row["items"]) if row else []


def save_bag(visitor, items):
    run(("INSERT INTO bags(visitor, items, updated_at) VALUES(?,?,?)"
         " ON CONFLICT(visitor) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at;",
         (visitor, json.dumps(items), now())))


def delete_bag(visitor):
    run(("DELETE FROM bags WHERE visitor = ?;", (visitor,)))


def bag_line_key(product_title, fmt, title, artist):
    """What says two lines are the same record: the shop's record key, else the shown name."""
    return ("record", product_title, fmt) if product_title else ("name", title, artist)


def keep_unbought(visitor, lines):
    """After an order, take the bought lines out of the bag and leave the ones
    the shopper unticked (or added in another tab meanwhile), ticked again
    for next time."""
    bought = {bag_line_key(l["product_title"], l["format"], l["title"], l["artist"]) for l in lines}
    left = [{k: v for k, v in i.items() if k != "skip"} for i in get_bag(visitor)
            if isinstance(i, dict) and bag_line_key(
                i.get("productTitle"), i.get("format"), i.get("title"), i.get("artist")) not in bought]
    if left:
        save_bag(visitor, left)
    else:
        delete_bag(visitor)


# ================================================================ products

def get_product(key):
    return query_one("SELECT * FROM products WHERE key = ?;", (key,))


def get_added_products():
    """The records the seller added on the dashboard, oldest first."""
    return query("SELECT * FROM products WHERE added = 1 ORDER BY created_at;")


def save_added_product(product):
    run(("INSERT INTO products(key, title, artist, format, label, price, stock, added, description,"
         " tracks, spotify, image, created_at) VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?);",
         (product["key"], product["title"], product["artist"], product["format"], product["label"],
          product["price"], product["stock"], product["description"], product["tracks"],
          product["spotify"], product["image"], now())))


def delete_added_product(key):
    """Only records added on the dashboard can be removed. False if there was none."""
    return run(("DELETE FROM products WHERE key = ? AND added = 1;", (key,))) > 0


def get_products():
    return query("SELECT * FROM products;")


def save_product_edit(key, change):
    """The seller's change to one record, written over its row: any of price, stock, sold_out, hidden."""
    run(*((f"UPDATE products SET {column} = ? WHERE key = ?;", (change[column], key))
          for column in ("price", "stock", "sold_out", "hidden") if column in change))


# ================================================================ orders

def save_order(order, lines):
    """Save a paid order and its lines, take what was bought off the shelf,
    and spend the store credit used: all in one go, so it can't half-happen."""
    statements = [(
        "INSERT INTO orders(id, account_id, customer_name, customer_email, placed_at, subtotal, shipping,"
        " credit, total, speed, eta, payment_method, payment_reference, payment_last4, address)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?);",
        (order["id"], order["account_id"], order["customer_name"], order["customer_email"], now(),
         order["subtotal"], order["shipping"], order["credit"], order["total"], order["speed"],
         order["eta"], order["payment_method"], order["payment_reference"], order["payment_last4"],
         order["address"]),
    )]
    for n, line in enumerate(lines, start=1):    # line 1 is the first record
        statements.append((
            "INSERT INTO order_items(order_id, line, product_title, format, title, artist, price, qty, image)"
            " VALUES(?,?,?,?,?,?,?,?,?);",
            (order["id"], n, line["product_title"], line["format"], line["title"], line["artist"],
             line["price"], line["qty"], line["image"]),
        ))
        # At 0 left, the record shows as sold out
        if line["left"] is not None:
            statements.append((
                "UPDATE products SET stock = ? WHERE key = ?;",
                (max(0, line["left"] - line["qty"]), f"{line['product_title']}|{line['format']}"),
            ))
    if order["account_id"] and order["credit"]:
        statements.append(("UPDATE accounts SET credit = credit - ? WHERE id = ?;",
                           (order["credit"], order["account_id"])))
    run(*statements)


def get_orders(account_id=None):
    """Orders, newest first: one account's, or everyone's when account_id is None."""
    if account_id is None:
        return query("SELECT * FROM orders ORDER BY placed_at DESC;")
    return query("SELECT * FROM orders WHERE account_id = ? ORDER BY placed_at DESC;", (account_id,))


def get_order(order_id):
    return query_one("SELECT * FROM orders WHERE id = ?;", (order_id,))


def order_exists(order_id):
    return get_order(order_id) is not None


def get_order_items():
    """Every order line, grouped by order: { order id: [line, ...] }."""
    items = {}
    for row in query("SELECT * FROM order_items ORDER BY order_id, line;"):
        items.setdefault(row["order_id"], []).append(row)
    return items


def cancel_order(order_id, allowed, by, reason=""):
    """Cancel an order that is still at one of the `allowed` statuses, and undo
    what placing it did: the records go back on the shelf and any store credit
    spent goes back to the customer. All at once, so it can't half-happen.
    False if there's no such order or it has moved past `allowed`."""
    con = connect()
    cur = con.cursor()
    marks = ",".join("?" * len(allowed))
    cur.execute(f"UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?"
                f" WHERE id = ? AND status IN ({marks});", (now(), by, reason or None, order_id, *allowed))
    if cur.rowcount == 0:
        con.close()
        return False
    # Back on the shelf (records that never run out have no count to change)
    for title, fmt, qty in cur.execute("SELECT product_title, format, qty FROM order_items"
                                       " WHERE order_id = ? AND product_title IS NOT NULL;", (order_id,)).fetchall():
        cur.execute("UPDATE products SET stock = stock + ? WHERE key = ? AND stock IS NOT NULL;",
                    (qty, f"{title}|{fmt}"))
    account_id, credit = cur.execute("SELECT account_id, credit FROM orders WHERE id = ?;", (order_id,)).fetchone()
    if account_id and credit:
        cur.execute("UPDATE accounts SET credit = credit + ? WHERE id = ?;", (credit, account_id))
    con.commit()
    con.close()
    return True


def set_order_status(order_id, status):
    """Move an order on; shipped and delivered also keep the time. False if no such order."""
    if status in ("shipped", "delivered"):
        return run((f"UPDATE orders SET status = ?, {status}_at = ? WHERE id = ?;", (status, now(), order_id))) > 0
    return run(("UPDATE orders SET status = ? WHERE id = ?;", (status, order_id))) > 0


# ================================================================ reviews

def get_reviews():
    return query("SELECT * FROM reviews ORDER BY date DESC;")


def save_review(review):
    """One review per record per order: a new one replaces the old."""
    if review["product"]:
        remove_old = ("DELETE FROM reviews WHERE account_id = ? AND order_id = ? AND product = ?;",
                      (review["account_id"], review["order_id"], review["product"]))
    else:
        remove_old = ("DELETE FROM reviews WHERE account_id = ? AND order_id = ? AND artist = ? AND name = ?;",
                      (review["account_id"], review["order_id"], review["artist"], review["name"]))
    run(remove_old,
        ("INSERT INTO reviews(id, product, artist, name, rating, text, author, account_id, order_id, date)"
         " VALUES(?,?,?,?,?,?,?,?,?,?);",
         (review["id"], review["product"], review["artist"], review["name"], review["rating"],
          review["text"], review["author"], review["account_id"], review["order_id"], now())))


# ================================================================ trade-ins

def get_tradeins(account_id=None):
    """Trade-ins, newest first: one account's, or everyone's when account_id is None."""
    if account_id is None:
        return query("SELECT * FROM tradeins ORDER BY sent_at DESC;")
    return query("SELECT * FROM tradeins WHERE account_id = ? ORDER BY sent_at DESC;", (account_id,))


def get_tradein(tradein_id):
    return query_one("SELECT * FROM tradeins WHERE id = ?;", (tradein_id,))


def save_tradein(tradein):
    run(("INSERT INTO tradeins(id, account_id, customer_name, customer_email, records, format, condition,"
         " copies, photo, estimate, sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?);",
         (tradein["id"], tradein["account_id"], tradein["customer_name"], tradein["customer_email"],
          tradein["records"], tradein["format"], tradein["condition"], tradein["copies"],
          tradein["photo"], tradein["estimate"], now())))


def decide_tradein(tradein, accept, offer):
    """Staff accept (the offer goes on the shopper's store credit) or decline."""
    decision = ("UPDATE tradeins SET status = ?, offer = ?, decided_at = ? WHERE id = ?;",
                ("accepted" if accept else "declined", offer, now(), tradein["id"]))
    if accept:
        run(decision, ("UPDATE accounts SET credit = credit + ? WHERE id = ?;", (offer, tradein["account_id"])))
    else:
        run(decision)


# ================================================================ the whole database (the /list page)

# The tables /list shows, in this order, and the file each is kept in. Table
# names can't be ? parameters, so only names from this list ever go into the SQL.
LIST_TABLES = {"orders": "orders", "order_items": "orders", "accounts": "accounts",
               "bags": "orders", "products": "products",
               "reviews": "reviews", "tradeins": "tradeins"}
HIDDEN_COLUMNS = {"password_hash"}     # never shown, even to staff


# The columns each table shows in its rows on /list. The panel beside the
# table shows every column of the row you pick, so these can stay short.
LIST_SUMMARY = {
    "orders":        ["id", "customer_name", "placed_at", "total", "payment_method", "status"],
    "order_items":   ["order_id", "line", "title", "format", "qty", "price"],
    "accounts":      ["first_name", "last_name", "email", "role", "credit", "created_at"],
    "bags":          ["visitor", "updated_at"],
    "products":      ["title", "artist", "format", "price", "stock", "sold_out", "hidden"],
    "reviews":       ["name", "author", "rating", "date"],
    "tradeins":      ["id", "customer_name", "records", "estimate", "offer", "status"],
}
MONEY_COLUMNS = {"price", "subtotal", "shipping", "credit", "total", "estimate", "offer"}
YES_NO_COLUMNS = {"sold_out", "hidden", "added"}    # saved as 1 / 0, shown as Yes / No
PICTURE_COLUMNS = {"image", "photo"}     # data: URLs or paths: shown as pictures, never searched
LIST_PAGE_SIZE = 25


def table_columns(name):
    return [c["name"] for c in query(f"PRAGMA table_info({name});") if c["name"] not in HIDDEN_COLUMNS]


def get_table(name):
    """One table's column names and every row, newest first (for the CSV download)."""
    columns = table_columns(name)
    rows = query(f"SELECT {', '.join(columns)} FROM {name} ORDER BY rowid DESC;")
    return {"name": name, "file": DB_FILES[LIST_TABLES[name]].name, "columns": columns, "rows": rows}


def get_table_page(name, search="", page=1):
    """One page of a table for /list: the summary columns of the rows that
    match the search (any column but pictures), newest first, plus their count."""
    columns = table_columns(name)
    where, params = "", ()
    if search:
        searched = [c for c in columns if c not in PICTURE_COLUMNS]
        where = "WHERE " + " OR ".join(f"CAST({c} AS TEXT) LIKE ?" for c in searched)
        params = tuple(f"%{search}%" for _ in searched)
    total = query_one(f"SELECT COUNT(*) AS n FROM {name} {where};", params)["n"]
    pages = max(1, -(-total // LIST_PAGE_SIZE))
    page = min(max(page, 1), pages)
    shown = [c for c in LIST_SUMMARY[name] if c in columns]
    # The id comes along even when it isn't a shown column (accounts' role form needs it)
    fetched = shown + (["id"] if "id" in columns and "id" not in shown else [])
    rows = query(f"SELECT rowid AS rowid_, {', '.join(fetched)} FROM {name} {where}"
                 f" ORDER BY rowid DESC LIMIT ? OFFSET ?;", params + (LIST_PAGE_SIZE, (page - 1) * LIST_PAGE_SIZE))
    return {"name": name, "file": DB_FILES[LIST_TABLES[name]].name, "columns": shown,
            "all_columns": columns, "rows": rows, "total": total, "page": page, "pages": pages}


def get_table_row(name, rowid):
    """Every column of one row, for the panel; None if there's no such row."""
    columns = table_columns(name)
    return query_one(f"SELECT rowid AS rowid_, {', '.join(columns)} FROM {name} WHERE rowid = ?;", (rowid,))


def list_sidebar():
    """The tables grouped by the file they're kept in, each with its row count."""
    groups = {}
    for name, part in LIST_TABLES.items():
        count = query_one(f"SELECT COUNT(*) AS n FROM {name};")["n"]
        groups.setdefault(DB_FILES[part].name, []).append({"name": name, "count": count})
    return [{"file": file, "tables": tables} for file, tables in groups.items()]


# ================================================================ the base catalogue

class CardReader(HTMLParser):
    """Collects the data-* attributes of every <article class="card"> on the Browse page."""

    def __init__(self):
        super().__init__()
        self.cards = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "article" and "card" in (attrs.get("class") or "").split():
            self.cards.append(attrs)


def read_browse_cards():
    """The records written in templates/browse.html, the shop's base catalogue."""
    reader = CardReader()
    reader.feed((ROOT / "templates" / "browse.html").read_text(encoding="utf-8"))
    products = []
    for card in reader.cards:
        stock = card.get("data-stock")
        products.append({
            "key": f"{card['data-title']}|{card['data-format']}",
            "title": card["data-title"], "artist": card.get("data-artist", ""),
            "format": card["data-format"], "label": card.get("data-label", ""),
            "price": round(float(card["data-price"])),
            "stock": int(stock) if stock not in (None, "") else None,
        })
    return products


# The same two demo accounts the sign-in pop-up offers (account.js)
DEMO_ACCOUNTS = [
    {
        "id": "demo-juan", "role": "shopper", "first_name": "Juan", "last_name": "dela Cruz",
        "email": "juan.delacruz@example.com", "phone": "0917 123 4567",
        "address": {
            "region": "130000000", "province": "Metro Manila", "city": "Quezon City",
            "barangay": "Teachers Village East", "postal": "1101",
            "street": "Unit 4B, 88 Maginhawa St.", "landmark": "Across the bakeshop",
        },
    },
    {
        "id": "demo-seller", "role": "seller", "first_name": "VenAudio", "last_name": "Staff",
        "email": "staff@venaudio.example", "phone": "", "address": None,
    },
]
DEMO_IDS = {a["id"] for a in DEMO_ACCOUNTS}


# ================================================================ the tables
# Made when app.py starts, like the CoffeeShop's orders table. Every one
# is "IF NOT EXISTS", so starting again never loses anything.
# Money is whole pesos; times are ISO 8601 strings in UTC.
# "products.products" means the products table in products.db; tables with no
# file in front go in accounts.db. A table can't point at another file's
# table with REFERENCES, so those links are noted in comments instead.

DB_DIR.mkdir(exist_ok=True)
con = connect()
cur = con.cursor()

# Shoppers and staff. The two demo accounts have no password.
cur.execute("""CREATE TABLE IF NOT EXISTS accounts(
    id            TEXT PRIMARY KEY,
    role          TEXT NOT NULL DEFAULT 'shopper',     -- 'shopper' or 'seller'
    first_name    TEXT NOT NULL,
    last_name     TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone         TEXT NOT NULL DEFAULT '',
    address       TEXT,                                -- JSON, the checkout address fields
    password_hash TEXT,                                -- werkzeug hash; NULL for demo accounts
    credit        INTEGER NOT NULL DEFAULT 0,          -- store credit in pesos
    created_at    TEXT NOT NULL
);""")

# One bag per browser (the visitor id kept in the session cookie)
cur.execute("""CREATE TABLE IF NOT EXISTS orders.bags(
    visitor    TEXT PRIMARY KEY,
    items      TEXT NOT NULL,                          -- JSON list of bag lines
    updated_at TEXT NOT NULL
);""")

# Every record the shop sells: the Browse page's cards (added = 0), copied in
# below, and the ones the seller adds on the dashboard (added = 1).
# price and stock are the record as it is now: the dashboard changes them
# straight away, and checkout takes what's bought off stock.
cur.execute("""CREATE TABLE IF NOT EXISTS products.products(
    key         TEXT PRIMARY KEY,                      -- "title|format"
    title       TEXT NOT NULL,
    artist      TEXT NOT NULL,
    format      TEXT NOT NULL,
    label       TEXT NOT NULL,
    price       INTEGER NOT NULL,
    stock       INTEGER,                               -- left now; NULL = never runs out
    added       INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    tracks      TEXT NOT NULL DEFAULT '',
    spotify     TEXT NOT NULL DEFAULT '',
    image       TEXT NOT NULL DEFAULT '',              -- data: URL for added records
    created_at  TEXT NOT NULL,
    sold_out    INTEGER NOT NULL DEFAULT 0,
    hidden      INTEGER NOT NULL DEFAULT 0
);""")

# Older shops kept the seller's changes apart: in a product_edits table, or in
# price_now / stock_left columns beside price and stock. Write those changes
# over price and stock, then drop the table and the columns.
have = {c[1] for c in cur.execute("PRAGMA products.table_info(products);")}
for column in ("sold_out", "hidden"):
    if column not in have:
        cur.execute(f"ALTER TABLE products.products ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0;")
if {"price_now", "stock_left"} <= have:
    cur.execute("UPDATE products.products SET price = COALESCE(price_now, price), stock = COALESCE(stock_left, stock);")
    cur.execute("ALTER TABLE products.products DROP COLUMN price_now;")
    cur.execute("ALTER TABLE products.products DROP COLUMN stock_left;")
if cur.execute("SELECT 1 FROM products.sqlite_master WHERE type = 'table' AND name = 'product_edits';").fetchone():
    cur.execute("""UPDATE products.products SET
        price    = COALESCE((SELECT e.price FROM products.product_edits e WHERE e.key = products.key), price),
        stock    = COALESCE((SELECT e.stock FROM products.product_edits e WHERE e.key = products.key), stock),
        sold_out = (SELECT e.sold_out FROM products.product_edits e WHERE e.key = products.key),
        hidden   = (SELECT e.hidden   FROM products.product_edits e WHERE e.key = products.key)
        WHERE key IN (SELECT key FROM products.product_edits);""")
    cur.execute("DROP TABLE products.product_edits;")

cur.execute("""CREATE TABLE IF NOT EXISTS orders.orders(
    id                TEXT PRIMARY KEY,                -- "VND-XXXXXX"
    account_id        TEXT,                            -- accounts.id; NULL for a guest
    customer_name     TEXT NOT NULL,
    customer_email    TEXT NOT NULL DEFAULT '',
    placed_at         TEXT NOT NULL,
    subtotal          INTEGER NOT NULL,
    shipping          INTEGER NOT NULL,
    credit            INTEGER NOT NULL DEFAULT 0,
    total             INTEGER NOT NULL,
    speed             TEXT NOT NULL,
    eta               TEXT NOT NULL DEFAULT '',
    payment_method    TEXT NOT NULL,
    payment_reference TEXT,
    payment_last4     TEXT,
    address           TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'processing',  -- processing, shipped, delivered, cancelled
    shipped_at        TEXT,
    delivered_at      TEXT,
    cancelled_at      TEXT,
    cancelled_by      TEXT,                            -- 'customer' or 'staff'
    cancel_reason     TEXT                             -- staff's reason, shown to the customer
);""")
# Shops made before orders could be cancelled: add those three columns
have = {c[1] for c in cur.execute("PRAGMA orders.table_info(orders);")}
for column in ("cancelled_at", "cancelled_by", "cancel_reason"):
    if column not in have:
        cur.execute(f"ALTER TABLE orders.orders ADD COLUMN {column} TEXT;")

cur.execute("""CREATE TABLE IF NOT EXISTS orders.order_items(
    order_id      TEXT NOT NULL REFERENCES orders(id),
    line          INTEGER NOT NULL,
    product_title TEXT,
    format        TEXT,
    title         TEXT NOT NULL,                       -- the name shown on the card
    artist        TEXT NOT NULL,
    price         INTEGER NOT NULL,
    qty           INTEGER NOT NULL,
    image         TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (order_id, line)
);""")

cur.execute("""CREATE TABLE IF NOT EXISTS reviews.reviews(
    id         TEXT PRIMARY KEY,
    product    TEXT NOT NULL DEFAULT '',               -- "title|format", '' for old orders
    artist     TEXT NOT NULL,
    name       TEXT NOT NULL,
    rating     INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    text       TEXT NOT NULL DEFAULT '',
    author     TEXT NOT NULL,
    account_id TEXT NOT NULL,                          -- accounts.id
    order_id   TEXT NOT NULL,                          -- orders.id
    date       TEXT NOT NULL
);""")

cur.execute("""CREATE TABLE IF NOT EXISTS tradeins.tradeins(
    id             TEXT PRIMARY KEY,                   -- "TRD-XXXXXX"
    account_id     TEXT NOT NULL,                      -- accounts.id
    customer_name  TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    records        TEXT NOT NULL,
    format         TEXT NOT NULL,
    condition      TEXT NOT NULL,
    copies         INTEGER NOT NULL,
    photo          TEXT NOT NULL DEFAULT '',           -- data: URL
    estimate       INTEGER NOT NULL,
    offer          INTEGER,
    status         TEXT NOT NULL DEFAULT 'pending',    -- pending, accepted, declined
    sent_at        TEXT NOT NULL,
    decided_at     TEXT
);""")

# The demo accounts
for a in DEMO_ACCOUNTS:
    cur.execute(
        "INSERT OR IGNORE INTO accounts(id, role, first_name, last_name, email, phone, address, created_at)"
        " VALUES(?,?,?,?,?,?,?,?);",
        (a["id"], a["role"], a["first_name"], a["last_name"], a["email"], a["phone"],
         json.dumps(a["address"]) if a["address"] else None, now()),
    )

# The Browse page's cards, so the server can check prices and stock. A new
# card is added with its price and stock; after that the price and stock here
# are the shop's own (the dashboard changes them), so only a card's artist and
# label still follow browse.html on the next start.
for p in read_browse_cards():
    cur.execute(
        "INSERT INTO products(key, title, artist, format, label, price, stock, added, created_at)"
        " VALUES(?,?,?,?,?,?,?,0,?)"
        " ON CONFLICT(key) DO UPDATE SET artist = excluded.artist, label = excluded.label"
        " WHERE products.added = 0;",
        (p["key"], p["title"], p["artist"], p["format"], p["label"], p["price"], p["stock"], now()),
    )

con.commit()
con.close()


# ================================================================ the app

def secret_key():
    """Flask signs the sign-in cookie with this. Made once, kept in secret_key.txt
    (not served, not in git), so sign-ins survive restarts."""
    path = ROOT / "secret_key.txt"
    if not path.exists():
        path.write_text(secrets.token_hex(32))
    return path.read_text().strip()


app = Flask(__name__, static_folder=None, template_folder="templates")
app.secret_key = secret_key()
app.config.update(
    MAX_CONTENT_LENGTH=8 * 1024 * 1024,            # a resized photo is ~100 KB; this is plenty
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_HTTPONLY=True,
)


class ApiError(Exception):
    """A problem to show the visitor: the message goes back as {"error": ...}."""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


@app.errorhandler(ApiError)
def api_error(err):
    return jsonify(error=str(err)), err.status


@app.errorhandler(413)
def too_large(_err):
    return jsonify(error="That's too big to send. Try a smaller picture."), 413


# ---------------------------------------------------------------- who's asking

def visitor_id():
    """Each browser gets an id of its own, kept in the session cookie. The bag hangs off it."""
    session.permanent = True
    if "visitor" not in session:
        session["visitor"] = uuid.uuid4().hex
    return session["visitor"]


def current_account():
    account_id = session.get("account")
    return get_account(account_id) if account_id else None


def require_account(message="Sign in first."):
    account = current_account()
    if account is None:
        raise ApiError(message, 401)
    return account


def require_seller():
    account = current_account()
    if account is None or account["role"] != "seller":
        raise ApiError("Only staff can do that.", 403)
    return account


# ---------------------------------------------------------------- reading what was sent

def body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("Expected a JSON object.")
    return data


def text(data, name, limit=200, required=True):
    value = data.get(name, "")
    value = value.strip() if isinstance(value, str) else ""
    if required and not value:
        raise ApiError(f"Missing {name}.")
    return value[:limit]


def whole(value, name, low=0, high=None):
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ApiError(f"{name} must be a number.")
    if number != number or number in (float("inf"), float("-inf")):
        raise ApiError(f"{name} must be a number.")
    number = round(number)
    if number < low or (high is not None and number > high):
        raise ApiError(f"{name} is out of range.")
    return number


# ---------------------------------------------------------------- rows -> what the pages expect

def profile(row):
    return {
        "id": row["id"], "role": row["role"],
        "firstName": row["first_name"], "lastName": row["last_name"],
        "name": f"{row['first_name']} {row['last_name']}",
        "initials": (row["first_name"][:1] + row["last_name"][:1]).upper(),
        "email": row["email"], "phone": row["phone"],
        "address": json.loads(row["address"]) if row["address"] else None,
    }


def order_json(row, items):
    order = {
        "id": row["id"], "accountId": row["account_id"], "placedAt": row["placed_at"],
        "items": [{
            "title": i["title"], "artist": i["artist"], "price": i["price"], "qty": i["qty"],
            "image": i["image"], "productTitle": i["product_title"], "format": i["format"],
        } for i in items],
        "subtotal": row["subtotal"], "shipping": row["shipping"], "credit": row["credit"],
        "total": row["total"], "speed": row["speed"], "eta": row["eta"],
        "payment": {"method": row["payment_method"], "reference": row["payment_reference"],
                    "last4": row["payment_last4"]},
        "address": row["address"], "status": row["status"],
        "customer": {"name": row["customer_name"], "email": row["customer_email"]},
    }
    if row["shipped_at"]:
        order["shippedAt"] = row["shipped_at"]
    if row["delivered_at"]:
        order["deliveredAt"] = row["delivered_at"]
    if row["cancelled_at"]:
        order["cancelledAt"] = row["cancelled_at"]
        order["cancelledBy"] = row["cancelled_by"]
        order["cancelReason"] = row["cancel_reason"] or ""
    return order


def review_json(r):
    return {
        "id": r["id"], "product": r["product"], "artist": r["artist"], "name": r["name"],
        "rating": r["rating"], "text": r["text"], "author": r["author"],
        "accountId": r["account_id"], "orderId": r["order_id"], "date": r["date"],
    }


def tradein_json(t):
    return {
        "id": t["id"], "accountId": t["account_id"],
        "customer": {"name": t["customer_name"], "email": t["customer_email"]},
        "records": t["records"], "format": t["format"], "condition": t["condition"],
        "copies": t["copies"], "photo": t["photo"], "estimate": t["estimate"], "offer": t["offer"],
        "status": t["status"], "sentAt": t["sent_at"], "decidedAt": t["decided_at"],
    }


def catalogue_json():
    """The seller's changes in the shape catalogue.js uses: { edits, added }."""
    edits = {}
    # Every record's price and stock as the shop has them now, laid over
    # what's written on the Browse page's cards
    for e in get_products():
        edit = {"price": e["price"]}
        if e["sold_out"]:
            edit["soldOut"] = True
        if e["hidden"]:
            edit["hidden"] = True
        if e["stock"] is not None:
            edit["stock"] = e["stock"]
        edits[e["key"]] = edit
    added = [{
        "title": p["title"], "artist": p["artist"], "format": p["format"], "label": p["label"],
        "price": p["price"], "desc": p["description"], "tracks": p["tracks"],
        "spotify": p["spotify"], "stock": p["stock"], "image": p["image"],
    } for p in get_added_products()]
    return {"edits": edits, "added": added}


def state():
    """Everything a page may show, for whoever is signed in on this browser."""
    account = current_account()
    seller = account is not None and account["role"] == "seller"
    items = get_order_items()
    every_order = [order_json(o, items.get(o["id"], [])) for o in get_orders()]

    if seller:
        orders = every_order
        tradeins = get_tradeins()
        credit = get_credits()
    elif account is not None:
        orders = [o for o in every_order if o["accountId"] == account["id"]]
        tradeins = get_tradeins(account["id"])
        credit = {account["id"]: account["credit"]}
    else:
        orders, tradeins, credit = [], [], {}

    return {
        "account": profile(account) if account else None,
        "bag": get_bag(visitor_id()),
        "orders": orders,
        # About's best sellers count every sale, but shoppers only need the records
        "sales": [{"placedAt": o["placedAt"], "items": o["items"]} for o in every_order
                  if o["status"] != "cancelled"],
        "reviews": [review_json(r) for r in get_reviews()],
        "tradeins": [tradein_json(t) for t in tradeins],
        "credit": credit,
        "catalogue": catalogue_json(),
    }


def with_state(**extra):
    return jsonify(**extra, state=state())


# ================================================================ the routes

@app.get("/api/state")
def get_state():
    return jsonify(state())


# ----- accounts

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def email_taken(email, except_id=None):
    account = get_account_by_email(email)
    return account is not None and account["id"] != except_id


def checked_details(data):
    details = {
        "first_name": text(data, "firstName", 60),
        "last_name": text(data, "lastName", 60),
        "email": text(data, "email", 120).lower(),
        "phone": text(data, "phone", 20, required=False),
    }
    if not EMAIL_RE.match(details["email"]):
        raise ApiError("Enter a valid email address.")
    return details


@app.post("/api/signup")
def sign_up():
    data = body()
    details = checked_details(data)
    password = data.get("password")
    if not isinstance(password, str) or len(password) < 8:
        raise ApiError("Your password needs at least 8 characters.")
    if email_taken(details["email"]):
        raise ApiError("That email already has an account. Sign in instead.", 409)

    account = {**details, "id": f"acct-{uuid.uuid4()}", "password_hash": generate_password_hash(password)}
    save_account(account)
    session["account"] = account["id"]
    return with_state()


@app.post("/api/signin")
def sign_in():
    data = body()
    password = data.get("password") if isinstance(data.get("password"), str) else ""
    account = get_account_by_email(text(data, "email", 120))
    if account is not None and account["id"] in DEMO_IDS:
        raise ApiError("The demo accounts don't use a password — choose one below instead.")
    # One message for "no such email" and "wrong password", so the form
    # doesn't tell a stranger which emails have accounts
    if account is None or not account["password_hash"] or not check_password_hash(account["password_hash"], password):
        raise ApiError("That email and password don't match an account.", 401)
    session["account"] = account["id"]
    return with_state()


# One click on a demo tile. (Still a demo: anyone can open the staff account.)
@app.post("/api/signin/demo")
def sign_in_demo():
    account_id = body().get("id")
    if account_id not in DEMO_IDS:
        raise ApiError("No such demo account.", 404)
    session["account"] = account_id
    return with_state()


@app.post("/api/signout")
def sign_out():
    session.pop("account", None)      # the visitor id stays, so the bag does too
    return with_state()


@app.put("/api/account")
def update_account():
    account = require_account()
    if account["id"] in DEMO_IDS:
        raise ApiError("Only accounts you created can be edited.", 403)
    details = checked_details(body())
    if email_taken(details["email"], account["id"]):
        raise ApiError("That email already belongs to another account.", 409)
    update_account_details(account["id"], details)
    return with_state()


ADDRESS_FIELDS = ("region", "province", "city", "barangay", "postal", "street", "landmark")


def checked_address(data):
    if not isinstance(data, dict):
        raise ApiError("Missing the address.")
    address = {f: text(data, f, 200, required=f != "landmark") for f in ADDRESS_FIELDS}
    if not re.fullmatch(r"\d{4}", address["postal"]):
        raise ApiError("Postal codes are 4 digits.")
    return address


@app.put("/api/account/address")
def update_address():
    account = require_account()
    address = checked_address(body())
    if account["id"] not in DEMO_IDS:      # the demo accounts are shared, so stay as they are
        save_account_address(account["id"], address)
    return with_state()


# ----- bag

@app.put("/api/bag")
def put_bag():
    items = body().get("items")
    if not isinstance(items, list) or len(items) > 100:
        raise ApiError("The bag should be a list.")
    save_bag(visitor_id(), items)
    return jsonify(ok=True)


# ----- orders

def product_now(key):
    """A record as the shop has it now: price, stock left, and whether it can be bought."""
    product = get_product(key)
    if product is None:
        return None
    left = product["stock"]
    buyable = not (product["hidden"] or product["sold_out"]) and (left is None or left > 0)
    return {"price": product["price"], "left": left, "buyable": buyable}


PAYMENTS = {"cod", "gcash", "maya", "card", "credit"}


@app.post("/api/orders")
def place_order():
    """Checkout, after payment worked: check the crate against the shop, then save
    the order (taking the stock and the credit), keep the address and take the
    bought records out of the bag."""
    data = body()
    order = data.get("order")
    if not isinstance(order, dict):
        raise ApiError("Missing the order.")
    items = order.get("items")
    if not isinstance(items, list) or not items or len(items) > 50:
        raise ApiError("Your crate is empty.")

    account = current_account()
    changed = "Your crate changed — check the summary, then place the order again."

    lines = []
    for item in items:
        if not isinstance(item, dict):
            raise ApiError("Bad crate line.")
        qty = whole(item.get("qty"), "Quantity", 1, 10)
        price = whole(item.get("price"), "Price")
        product_title = item.get("productTitle") if isinstance(item.get("productTitle"), str) else None
        fmt = item.get("format") if isinstance(item.get("format"), str) else None
        left = None
        if product_title:
            shop = product_now(f"{product_title}|{fmt}")
            if shop is None or not shop["buyable"] or shop["price"] != price:
                raise ApiError(changed, 409)
            if shop["left"] is not None and qty > shop["left"]:
                raise ApiError(changed, 409)
            left = shop["left"]
        image = item.get("image") if isinstance(item.get("image"), str) else ""
        lines.append({
            "product_title": product_title, "format": fmt, "qty": qty, "price": price, "left": left,
            "title": text(item, "title", 200), "artist": text(item, "artist", 200),
            "image": image if len(image) < 400_000 else "",
        })

    subtotal = sum(line["price"] * line["qty"] for line in lines)
    shipping = whole(order.get("shipping"), "Shipping", 0, 1000)
    credit = whole(order.get("credit", 0), "Credit")
    if credit and (account is None or credit > account["credit"] or credit > subtotal + shipping):
        raise ApiError("That's more store credit than you have.", 409)
    total = subtotal + shipping - credit

    payment = order.get("payment") if isinstance(order.get("payment"), dict) else {}
    method = payment.get("method")
    if method not in PAYMENTS or (method == "credit") != (total == 0):
        raise ApiError("Pick how you'd like to pay.")

    customer = data.get("customer") if isinstance(data.get("customer"), dict) else {}
    if account is not None:
        name, email = f"{account['first_name']} {account['last_name']}", account["email"]
    else:
        name = text(customer, "name", 120, required=False) or "Guest"
        email = text(customer, "email", 120, required=False)

    address = checked_address(data["saveAddress"]) if data.get("saveAddress") else None

    order_id = short_id("VND")
    while order_exists(order_id):
        order_id = short_id("VND")

    save_order({
        "id": order_id, "account_id": account["id"] if account else None,
        "customer_name": name, "customer_email": email,
        "subtotal": subtotal, "shipping": shipping, "credit": credit, "total": total,
        "speed": order.get("speed") if order.get("speed") in ("standard", "express") else "standard",
        "eta": text(order, "eta", 80, required=False),
        "payment_method": method,
        "payment_reference": str(payment.get("reference"))[:40] if payment.get("reference") else None,
        "payment_last4": str(payment.get("last4"))[:4] if method == "card" and payment.get("last4") else None,
        "address": text(order, "address", 400),
    }, lines)

    if address and account is not None and account["id"] not in DEMO_IDS:
        save_account_address(account["id"], address)
    keep_unbought(visitor_id(), lines)

    # `saved`: whether it shows on My orders (guests have no account to show it under)
    return with_state(id=order_id, saved=account is not None)


ORDER_STATUSES = ("processing", "shipped", "delivered")


@app.patch("/api/orders/<order_id>")
def update_order_status(order_id):
    require_seller()
    status = body().get("status")
    if status not in ORDER_STATUSES:
        raise ApiError("Unknown status.")
    order = get_order(order_id)
    if order is None:
        raise ApiError("No such order.", 404)
    if order["status"] == "cancelled":
        raise ApiError("That order was cancelled, so it can't be shipped or delivered.", 409)
    set_order_status(order_id, status)
    return with_state()


CANCEL_REASON_MAX = 200


@app.post("/api/orders/<order_id>/cancel")
def cancel_order_route(order_id):
    """Staff can cancel an order until it's delivered, with a reason the
    customer sees. A customer can cancel their own order until it ships."""
    account = require_account("Sign in to cancel an order.")
    order = get_order(order_id)
    staff = account["role"] == "seller"
    if order is None or not (staff or order["account_id"] == account["id"]):
        raise ApiError("That isn't one of your orders.", 404)
    if order["status"] == "cancelled":
        raise ApiError("That order is already cancelled.", 409)
    if staff:
        reason = str(body().get("reason") or "").strip()[:CANCEL_REASON_MAX]
        done = cancel_order(order_id, ("processing", "shipped"), "staff", reason)
        problem = "That order has been delivered, so it can't be cancelled."
    else:
        done = cancel_order(order_id, ("processing",), "customer")
        problem = "That order has already shipped, so it can't be cancelled. Get in touch through the Contact page."
    if not done:
        raise ApiError(problem, 409)
    return with_state()


# ----- reviews

REVIEW_MAX = 500


@app.post("/api/reviews")
def write_review():
    account = require_account("Sign in to write a review.")
    data = body()
    order = get_order(data.get("orderId"))
    if order is None or order["account_id"] != account["id"]:
        raise ApiError("That isn't one of your orders.", 404)
    if order["status"] != "delivered":
        raise ApiError("You can review a record once it has arrived.")
    rating = whole(data.get("rating"), "Rating", 0, 5)
    if rating < 1:
        raise ApiError("Pick from one to five stars.")

    # The record must be a line of this order: the same record key when the
    # order kept one, else the same artist and shown name
    item = data.get("item") if isinstance(data.get("item"), dict) else {}
    line = next((i for i in get_order_items().get(order["id"], [])
                 if i["title"] == item.get("title") and i["artist"] == item.get("artist")
                 and (not item.get("productTitle")
                      or (i["product_title"] == item.get("productTitle") and i["format"] == item.get("format")))),
                None)
    if line is None:
        raise ApiError("That record isn't in this order.", 404)

    review_id = short_id("rev").lower()
    save_review({
        "id": review_id,
        "product": f"{line['product_title']}|{line['format']}" if line["product_title"] else "",
        "artist": line["artist"], "name": line["title"], "rating": rating,
        "text": text(data, "text", REVIEW_MAX, required=False),
        "author": f"{account['first_name']} {account['last_name'][:1].upper()}.",
        "account_id": account["id"], "order_id": order["id"],
    })
    return with_state(id=review_id)


# ----- trade-ins and store credit

TRADE_VALUES = {"Vinyl LP": 400, "CD": 150, "Boxset": 600, "Cassette": 100}
TRADE_CONDITIONS = {"Mint": 1, "Very Good": 0.6, "Played to death": 0.15}
TRADE_MAX_COPIES = 20
PHOTO_RE = re.compile(r"^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$")


def trade_estimate(fmt, condition, copies):
    """Same sum as tradeEstimate() in account.js: per-copy value x condition, to the nearest ₱10."""
    return round(TRADE_VALUES[fmt] * TRADE_CONDITIONS[condition] * min(copies, TRADE_MAX_COPIES) / 10) * 10


@app.post("/api/tradeins")
def send_tradein():
    account = require_account("Sign in first — the credit goes on your account.")
    data = body()
    fmt, condition = data.get("format"), data.get("condition")
    if fmt not in TRADE_VALUES:
        raise ApiError("Pick what you're trading.")
    if condition not in TRADE_CONDITIONS:
        raise ApiError("Pick their condition.")
    copies = whole(data.get("copies"), "Copies", 1, TRADE_MAX_COPIES)
    photo = data.get("photo") if isinstance(data.get("photo"), str) else ""
    if not PHOTO_RE.match(photo):
        raise ApiError("Add a photo of the records.")

    tradein_id = short_id("TRD")
    save_tradein({
        "id": tradein_id, "account_id": account["id"],
        "customer_name": f"{account['first_name']} {account['last_name']}",
        "customer_email": account["email"],
        "records": text(data, "records", 200), "format": fmt, "condition": condition,
        "copies": copies, "photo": photo, "estimate": trade_estimate(fmt, condition, copies),
    })
    return with_state(id=tradein_id)


@app.post("/api/tradeins/<tradein_id>/decision")
def decide_tradein_route(tradein_id):
    require_seller()
    data = body()
    accept = bool(data.get("accept"))
    offer = whole(data.get("offer"), "Offer") if accept else None
    tradein = get_tradein(tradein_id)
    if tradein is None:
        raise ApiError("No such trade-in.", 404)
    if tradein["status"] != "pending":
        raise ApiError("Already decided.", 409)    # say, in another tab
    decide_tradein(tradein, accept, offer)
    return with_state(id=tradein_id)


# ----- the seller's catalogue changes

FORMATS = {"vinyl", "cd", "cassette", "boxset"}
SPOTIFY_RE = re.compile(r"^(album|track)/[A-Za-z0-9]{22}$")


@app.patch("/api/catalogue/<path:key>")
def edit_product(key):
    """Change one record's price, stock, sold-out or hidden flag."""
    require_seller()
    data = body()
    if get_product(key) is None:
        raise ApiError("No such record.", 404)
    change = {}
    if "price" in data:
        change["price"] = whole(data["price"], "Price", 1, 1_000_000)
    if "stock" in data:
        change["stock"] = whole(data["stock"], "Stock", 0, 100_000)
    if "soldOut" in data:
        change["sold_out"] = int(bool(data["soldOut"]))
    if "hidden" in data:
        change["hidden"] = int(bool(data["hidden"]))
    save_product_edit(key, change)
    return with_state()


@app.post("/api/catalogue")
def add_product():
    """A new record from the dashboard's Add form."""
    require_seller()
    data = body()
    title, fmt = text(data, "title", 120), data.get("format")
    # "vinyl", or "vinyl signed" for a signed copy (FORMAT_LABELS in seller.js)
    if not isinstance(fmt, str) or fmt.removesuffix(" signed") not in FORMATS:
        raise ApiError("Pick a format.")
    image = data.get("image") if isinstance(data.get("image"), str) else ""
    if not PHOTO_RE.match(image):
        raise ApiError("Add a picture of the record.")
    spotify = data.get("spotify") or ""
    if spotify and not SPOTIFY_RE.match(spotify):
        raise ApiError("That isn't a Spotify album or song link.")
    key = f"{title}|{fmt}"
    if get_product(key) is not None:
        raise ApiError("The shop already has that record in that format.", 409)
    stock = data.get("stock")
    save_added_product({
        "key": key, "title": title, "artist": text(data, "artist", 120), "format": fmt,
        "label": text(data, "label", 80), "price": whole(data.get("price"), "Price", 1, 1_000_000),
        "stock": None if stock in (None, "") else whole(stock, "Stock", 0, 100_000),
        "description": text(data, "desc", 600, required=False),
        "tracks": text(data, "tracks", 2000, required=False),
        "spotify": spotify, "image": image,
    })
    return with_state()


@app.delete("/api/catalogue/<path:key>")
def remove_product(key):
    """Only records added on the dashboard can be removed; the originals can be hidden."""
    require_seller()
    if not delete_added_product(key):
        raise ApiError("Only records added on the dashboard can be removed.", 404)
    return with_state()


@app.route("/api/<path:_rest>", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
def api_not_found(_rest):
    raise ApiError("No such API endpoint.", 404)


# ----- the pages

# Each one is templates/<name>.html, filled into templates/base.html. They keep
# their .html addresses, so every link and script in the site still works.
PAGES = {"index", "browse", "about", "contact", "checkout", "orders", "account", "seller"}


@app.get("/")
def home():
    return render_template("index.html", page="index")


@app.get("/<name>.html")
def page(name):
    if name not in PAGES:
        abort(404)
    response = app.make_response(render_template(f"{name}.html", page=name))
    response.headers["Cache-Control"] = "no-cache"    # edits show up on reload
    return response


# ----- the database as tables (staff only), like CoffeeShop's /list

PH_TIME = timezone(timedelta(hours=8))   # the Philippines has no daylight saving


@app.template_filter("ph_time")
def ph_time(value):
    """2026-12-11T19:51:50.393Z (UTC, as saved) -> 12 Dec 2026, 3:51:50 am (Philippine time)."""
    try:
        when = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(PH_TIME)
    except (AttributeError, ValueError):
        return value        # not a time after all: show it as saved
    return f"{when.day} {when:%b %Y}, {when.hour % 12 or 12}:{when:%M:%S} {'am' if when.hour < 12 else 'pm'}"


@app.template_filter("pesos")
def pesos(value):
    return f"\u2212\u20b1{-value:,}" if value < 0 else f"\u20b1{value:,}"


@app.template_filter("pretty_json")
def pretty_json(value):
    """A JSON array or object, indented; None if the text isn't one."""
    if not isinstance(value, str) or value[:1] not in "[{":
        return None
    try:
        return json.dumps(json.loads(value), indent=2, ensure_ascii=False)
    except ValueError:
        return None


def int_arg(name, default):
    try:
        return int(request.args.get(name, default))
    except (TypeError, ValueError):
        return default


def require_staff():
    account = current_account()
    if account is None or account["role"] != "seller":
        abort(403)
    return account


@app.get("/list")
def list_page():
    """One table at a time, with every column of the picked row in a panel beside it."""
    account = require_staff()
    name = request.args.get("table", "orders")
    if name not in LIST_TABLES:
        abort(404)
    search = request.args.get("q", "").strip()[:100]
    table = get_table_page(name, search, int_arg("page", 1))
    rowid = int_arg("row", 0)
    row = get_table_row(name, rowid) if rowid else None
    if row is None and table["rows"]:
        row = get_table_row(name, table["rows"][0]["rowid_"])    # nothing picked: the newest row
    lines = []
    if name == "orders" and row is not None:
        lines = query("SELECT rowid AS rowid_, * FROM order_items WHERE order_id = ? ORDER BY line;", (row["id"],))
    # Accounts whose role can't be changed here: your own (so you can't lock
    # yourself out) and the two demo accounts (the shop needs both)
    locked = DEMO_IDS | {account["id"]}
    return render_template("list.html", page="list", sidebar=list_sidebar(), table=table, search=search,
                           row=row, lines=lines, locked=locked, me=account["id"], demo_ids=DEMO_IDS,
                           money=MONEY_COLUMNS, pictures=PICTURE_COLUMNS, yes_no=YES_NO_COLUMNS)


@app.get("/list/<name>.csv")
def list_csv(name):
    """A table as a CSV file, every row and column (but password hashes)."""
    require_staff()
    if name not in LIST_TABLES:
        abort(404)
    table = get_table(name)
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(table["columns"])
    writer.writerows([row[c] for c in table["columns"]] for row in table["rows"])
    return Response(out.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": f"attachment; filename={name}.csv"})


ROLES = ("shopper", "seller")


@app.post("/list/accounts/<account_id>/role")
def change_role(account_id):
    """The role dropdown on /list. A plain form, like CoffeeShop's order form."""
    account = require_staff()
    role = request.form.get("role")
    if (role not in ROLES or account_id in DEMO_IDS or account_id == account["id"]
            or get_account(account_id) is None):
        abort(400)
    set_account_role(account_id, role)
    back = request.form.get("back", "")
    # Back to the same view of the table; only ever a /list?... address
    return redirect(back if back.startswith("/list?") else "/list?table=accounts")


# ----- the site's own files (CSS, JS, pictures, sound, data)

# Only these kinds of file are served, and nothing from the private folders,
# so the db/ files, secret_key.txt, this file and the git history stay off the web.
PUBLIC_TYPES = {".css", ".js", ".json", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
                ".ico", ".mp3", ".mp4", ".webm", ".ogg", ".pdf", ".woff", ".woff2"}
PRIVATE_DIRS = {"db", "templates", "tools", ".venv", "__pycache__"}


@app.get("/<path:path>")
def site_file(path):
    parts = Path(path).parts
    if (not parts or parts[0] in PRIVATE_DIRS or any(p.startswith(".") for p in parts)
            or Path(path).suffix.lower() not in PUBLIC_TYPES):
        abort(404)
    response = send_from_directory(ROOT, path)
    if path.endswith((".js", ".css")):
        response.headers["Cache-Control"] = "no-cache"    # edits show up on reload
    return response


# ================================================================ start

if __name__ == "__main__":
    app.run(debug=True, host="0.0.0.0", port=5500)
