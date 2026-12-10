import type { Database } from 'bun:sqlite';
import { catalogFor, type DemoAccount } from './data';
import { hex, isoAgo, ms, pick, rng } from './util';

/**
 * Seed content of the storage area: KV keys, D1 schemas and rows, R2 objects and bucket
 * policies. Resource identities (namespace ids, database uuids, bucket names, custom domains)
 * come from the cross-product catalogue in `data.ts`.
 */

// =======================================================================================
// KV
// =======================================================================================

export interface KvKeySeed {
  name: string;
  value: string | Uint8Array;
  /** Seconds from the demo start until the key expires. */
  expiresIn?: number;
  metadata?: Record<string, unknown>;
}

export interface KvNamespaceSeed {
  id: string;
  title: string;
  keys: KvKeySeed[];
}

const json = (value: unknown) => JSON.stringify(value);
const pretty = (value: unknown) => JSON.stringify(value, null, 2);

/** 1x1 transparent PNG: a value that is not text. */
const TINY_PNG = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
);

function sessionKeys(): KvKeySeed[] {
  const next = rng('kv:sessions');
  const currencies = ['EUR', 'USD', 'GBP'];
  const skus = ['NW-1001', 'NW-1014', 'NW-2040', 'NW-2203', 'NW-3310', 'NW-4102'];
  return Array.from({ length: 14 }, (_, i) => {
    const id = hex(`kv-session:${i}`, 24);
    const items = Array.from({ length: 1 + Math.floor(next() * 3) }, () => ({ sku: pick(next, skus), quantity: 1 + Math.floor(next() * 3) }));
    return {
      name: `session:${id}`,
      value: json({
        userId: next() < 0.3 ? null : 1000 + Math.floor(next() * 900),
        cart: items,
        currency: pick(next, currencies),
        lastSeen: isoAgo(ms.minutes(3 + Math.floor(next() * 600))),
      }),
      expiresIn: 1800 + Math.floor(next() * 86_400 * 6),
      metadata: { region: pick(next, ['weur', 'enam', 'apac']), device: pick(next, ['mobile', 'desktop', 'tablet']) },
    };
  });
}

const KV_SEEDS: Record<string, () => KvKeySeed[]> = {
  'storefront-sessions': sessionKeys,
  'feature-flags': () => [
    { name: 'flag:checkout-v2', value: json({ enabled: true, rollout: 25, owner: 'storefront' }), metadata: { updatedBy: 'jordan@northwind.example', ticket: 'SHOP-412' } },
    { name: 'flag:express-shipping', value: json({ enabled: true, rollout: 100, countries: ['DE', 'NL', 'FR', 'BE'] }), metadata: { updatedBy: 'riley@northwind.example' } },
    { name: 'flag:gift-cards', value: json({ enabled: false, rollout: 0, reason: 'payment provider contract pending' }), metadata: { updatedBy: 'morgan@northwind.example' } },
    { name: 'flag:new-search', value: json({ enabled: true, rollout: 60, variant: 'typeahead-b' }), metadata: { updatedBy: 'jordan@northwind.example', ticket: 'SHOP-388' } },
    { name: 'flag:holiday-banner', value: 'on', expiresIn: 86_400 * 18, metadata: { updatedBy: 'riley@northwind.example', note: 'expires after the holiday campaign' } },
    { name: 'flag:maintenance-mode', value: 'off' },
    { name: 'flag:price-rounding', value: 'half-even' },
    { name: 'flag:recommendations', value: json({ enabled: true, rollout: 10, model: 'co-purchase-v3', fallback: 'bestsellers' }) },
    { name: 'kill-switch:order-webhooks', value: 'false', metadata: { runbook: 'https://docs.northwind.example/runbooks/order-webhooks' } },
    { name: 'kill-switch:image-resizer', value: 'false' },
    { name: 'experiment:pdp-layout', value: json({ arms: ['control', 'gallery-left', 'gallery-top'], weights: [50, 25, 25], startedAt: isoAgo(ms.days(9)) }), expiresIn: 86_400 * 21 },
    {
      name: 'experiment:free-shipping-threshold',
      value: pretty({
        description: 'Tests the free shipping threshold per market. Values are in minor units of the storefront currency.',
        arms: [
          { id: 'control', thresholds: { EUR: 7500, USD: 8500, GBP: 6500 }, weight: 40 },
          { id: 'lower', thresholds: { EUR: 5900, USD: 6900, GBP: 4900 }, weight: 30 },
          { id: 'tiered', thresholds: { EUR: [4900, 9900], USD: [5900, 10900], GBP: [3900, 8900] }, weight: 30 },
        ],
        guardrails: { minMarginPercent: 18, maxDailyOrders: 4000, excludeCountries: ['CH', 'NO'] },
        owner: 'growth@northwind.example',
        startedAt: isoAgo(ms.days(4)),
      }),
      metadata: { updatedBy: 'morgan@northwind.example', ticket: 'GROWTH-77' },
    },
  ],
  'edge-config': () => [
    { name: 'config/redirects.json', value: pretty({ '/sale': '/collections/winter-sale', '/help': 'https://docs.northwind.example/', '/jobs': '/about#careers', '/b2b': 'https://northwind.example/wholesale' }) },
    { name: 'config/maintenance', value: 'false' },
    { name: 'config/rate-limits.json', value: json({ '/api/cart': { perMinute: 120 }, '/api/checkout': { perMinute: 20 }, '/api/search': { perMinute: 300 } }) },
    { name: 'geo/eu-countries', value: 'AT,BE,BG,CY,CZ,DE,DK,EE,ES,FI,FR,GR,HR,HU,IE,IT,LT,LU,LV,MT,NL,PL,PT,RO,SE,SI,SK' },
    { name: 'geo/shipping-zones.json', value: json({ zone1: ['DE', 'NL', 'BE', 'LU'], zone2: ['FR', 'AT', 'DK', 'PL', 'CZ'], zone3: ['ES', 'IT', 'SE', 'FI', 'IE', 'PT'] }) },
    { name: 'banner/html', value: '<div class="banner banner--info">Order by 20 December for delivery before the holidays. <a href="/shipping">Shipping times</a></div>', expiresIn: 86_400 * 10 },
    { name: 'robots.txt', value: 'User-agent: *\nDisallow: /cart\nDisallow: /checkout\nDisallow: /account\nSitemap: https://northwind-shop.example/sitemap.xml\n' },
    { name: 'assets/pixel.png', value: TINY_PNG, metadata: { contentType: 'image/png' } },
    { name: 'origins/storefront', value: json({ primary: 'https://origin-eu.northwind-shop.example', fallback: 'https://origin-us.northwind-shop.example', timeoutMs: 4000 }) },
    {
      name: 'cache/collections/winter-sale/filters/color=forest-green/size=m/material=recycled-wool/sort=price-asc/page=1/locale=de-DE/currency=EUR/v=2026-12-03',
      value: json({ ids: [1014, 1017, 2040, 2203, 3310], total: 5, generatedAt: isoAgo(ms.hours(5)) }),
      expiresIn: 3600 * 6,
    },
  ],
  'content-cache': () => [
    { name: 'page:/', value: '<!doctype html><title>Aurora Studio</title><main><h1>Aurora Studio</h1><p>Photography and motion for brands that like quiet pictures.</p></main>', expiresIn: 900 },
    { name: 'page:/work', value: '<!doctype html><title>Work - Aurora Studio</title><main><h1>Selected work</h1></main>', expiresIn: 900 },
    { name: 'page:/work/harbour-lights', value: '<!doctype html><title>Harbour Lights</title><main><h1>Harbour Lights</h1><p>A night series shot over three winters.</p></main>', expiresIn: 1200 },
    { name: 'page:/work/paper-gardens', value: '<!doctype html><title>Paper Gardens</title><main><h1>Paper Gardens</h1></main>', expiresIn: 1200 },
    { name: 'page:/contact', value: '<!doctype html><title>Contact - Aurora Studio</title><main><form method="post" action="https://forms.aurora-studio.example/submit"></form></main>', expiresIn: 3600 },
    { name: 'manifest.json', value: pretty({ version: 41, builtAt: isoAgo(ms.hours(26)), routes: ['/', '/work', '/work/harbour-lights', '/work/paper-gardens', '/contact'] }) },
    { name: 'feed:press', value: json({ items: [{ title: 'Paper Gardens opens in spring', url: 'https://aurora-press.example/news/paper-gardens' }], fetchedAt: isoAgo(ms.minutes(40)) }), expiresIn: 1800 },
    { name: 'settings:theme', value: 'dusk' },
  ],
};

export function seedKvNamespaces(account: DemoAccount): KvNamespaceSeed[] {
  return catalogFor(account).kv.map((ns) => ({ id: ns.id, title: ns.title, keys: (KV_SEEDS[ns.title] ?? (() => []))() }));
}

// =======================================================================================
// D1
// =======================================================================================

export interface D1DatabaseSeed {
  uuid: string;
  name: string;
  createdAt: string;
  /** Creates schema and rows in a fresh in-memory SQLite database. */
  setup(db: Database): void;
}

const FIRST_NAMES = ['Ada', 'Bram', 'Carmen', 'Dov', 'Elin', 'Farid', 'Greta', 'Hugo', 'Ines', 'Jonas', 'Kaja', 'Lior', 'Mira', 'Niko', 'Oona', 'Pavel', 'Quinn', 'Rosa', 'Stellan', 'Tove'];
const LAST_NAMES = ['Lindqvist', 'Okafor', 'Marchetti', 'Brandt', 'Halloran', 'Navarro', 'Petrov', 'Sorensen', 'Takeda', 'Vasquez', 'Winther', 'Yilmaz', 'Abara', 'Castell', 'Dufour'];
const COUNTRIES = ['DE', 'NL', 'FR', 'BE', 'AT', 'DK', 'SE', 'ES', 'IT', 'PL', 'IE', 'GB', 'US'];
const MAIL_DOMAINS = ['mail.example', 'post.example', 'inbox.example', 'northwind-labs.example'];

function sqlTime(agoMs: number): string {
  return isoAgo(agoMs).replace('T', ' ').slice(0, 19);
}

function setupOrdersDb(db: Database): void {
  db.exec(`
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      country TEXT NOT NULL,
      marketing_opt_in INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      stock INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded')),
      currency TEXT NOT NULL DEFAULT 'EUR',
      total_cents INTEGER NOT NULL,
      shipping_country TEXT NOT NULL,
      placed_at TEXT NOT NULL,
      shipped_at TEXT,
      note TEXT
    );
    CREATE TABLE order_items (
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL,
      PRIMARY KEY (order_id, product_id)
    ) WITHOUT ROWID;
    CREATE TABLE webhook_deliveries (
      id TEXT PRIMARY KEY,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      event TEXT NOT NULL,
      status_code INTEGER,
      attempts INTEGER NOT NULL DEFAULT 1,
      payload TEXT NOT NULL,
      delivered_at TEXT
    );
    CREATE TABLE refunds (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      amount_cents INTEGER NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_orders_customer ON orders(customer_id);
    CREATE INDEX idx_orders_placed_at ON orders(placed_at DESC);
    CREATE INDEX idx_orders_open ON orders(status) WHERE status IN ('pending', 'paid');
    CREATE INDEX idx_products_category ON products(category, active);
    CREATE INDEX idx_webhooks_order ON webhook_deliveries(order_id);
    CREATE VIEW v_daily_revenue AS
      SELECT substr(placed_at, 1, 10) AS day, count(*) AS orders, sum(total_cents) AS revenue_cents
      FROM orders WHERE status NOT IN ('cancelled', 'refunded') GROUP BY 1;
  `);
  const next = rng('d1:orders-db');
  const insert = db.transaction(() => {
    const migration = db.prepare('INSERT INTO schema_migrations VALUES (?, ?)');
    ['0001_init', '0002_products_category_index', '0003_webhook_deliveries', '0004_orders_open_index', '0005_refunds'].forEach((version, i) =>
      migration.run(version, sqlTime(ms.days(210 - i * 44)))
    );

    const customer = db.prepare('INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?)');
    for (let id = 1; id <= 64; id++) {
      const first = pick(next, FIRST_NAMES);
      const last = pick(next, LAST_NAMES);
      customer.run(id, `${first}.${last}.${id}@${pick(next, MAIL_DOMAINS)}`.toLowerCase(), `${first} ${last}`, pick(next, COUNTRIES), next() < 0.4 ? 1 : 0, sqlTime(ms.days(1 + next() * 400)));
    }

    const categories: Array<[string, string[]]> = [
      ['outerwear', ['Harbour Parka', 'Fjord Rain Jacket', 'Quilted Field Vest', 'Wool Overshirt']],
      ['knitwear', ['Fisherman Sweater', 'Merino Crew Neck', 'Ribbed Beanie', 'Lambswool Scarf', 'Alpaca Cardigan']],
      ['footwear', ['Trail Boot', 'Canvas Deck Shoe', 'Felt Slipper']],
      ['home', ['Enamel Mug', 'Linen Throw', 'Beeswax Candle', 'Oak Serving Board', 'Stoneware Bowl Set']],
      ['accessories', ['Waxed Canvas Tote', 'Leather Card Holder', 'Brass Key Ring', 'Field Notebook (3-pack)']],
    ];
    const product = db.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?)');
    const prices: number[] = [0];
    let productId = 0;
    categories.forEach(([category, names], c) => {
      for (const name of names) {
        for (const variant of ['', ' (Forest)', ' (Slate)'].slice(0, name.length % 3 === 0 ? 3 : 2)) {
          productId++;
          const price = (9 + Math.floor(next() * 190)) * 100 + 95;
          prices.push(price);
          product.run(productId, `NW-${(c + 1) * 1000 + productId}`, `${name}${variant}`, category, price, Math.floor(next() * 240), next() < 0.92 ? 1 : 0);
        }
      }
    });

    const order = db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const item = db.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?)');
    const hook = db.prepare('INSERT INTO webhook_deliveries VALUES (?, ?, ?, ?, ?, ?, ?)');
    const notes = [null, null, null, null, 'Gift wrap, please.', 'Leave with the neighbour at number 14 if nobody is home.', 'Customer asked for a single parcel.', 'Address corrected by support (ticket #48213).'];
    for (let id = 1; id <= 236; id++) {
      const ageMs = ms.minutes(20) + Math.pow(next(), 1.6) * ms.days(120);
      const ageDays = ageMs / ms.days(1);
      const roll = next();
      const status = ageDays < 1 ? (roll < 0.5 ? 'pending' : 'paid') : ageDays < 4 ? (roll < 0.2 ? 'paid' : 'shipped') : roll < 0.06 ? 'cancelled' : roll < 0.1 ? 'refunded' : 'delivered';
      const lines = new Map<number, number>();
      const count = 1 + Math.floor(next() * 4);
      while (lines.size < count) lines.set(1 + Math.floor(next() * productId), 1 + Math.floor(next() * 3));
      let total = 0;
      for (const [pid, quantity] of lines) total += prices[pid]! * quantity;
      const country = pick(next, COUNTRIES);
      const shipped = status === 'shipped' || status === 'delivered' || status === 'refunded' ? sqlTime(Math.max(0, ageMs - ms.hours(20 + next() * 40))) : null;
      order.run(10_000 + id, 1 + Math.floor(next() * 64), status, country === 'GB' ? 'GBP' : country === 'US' ? 'USD' : 'EUR', total, country, sqlTime(ageMs), shipped, pick(next, notes));
      for (const [pid, quantity] of lines) item.run(10_000 + id, pid, quantity, prices[pid]!);
      if (id % 4 === 0) {
        const failed = next() < 0.15;
        hook.run(
          hex(`webhook:${id}`, 26),
          10_000 + id,
          status === 'cancelled' ? 'order.cancelled' : 'order.paid',
          failed ? 503 : 200,
          failed ? 5 : 1,
          JSON.stringify({ id: `evt_${hex(`evt:${id}`, 16)}`, type: 'order.paid', data: { orderId: 10_000 + id, totalCents: total, currency: 'EUR', lines: [...lines].map(([p, q]) => ({ productId: p, quantity: q })) }, deliveredTo: 'https://hooks.northwind-shop.example/erp/orders' }),
          failed ? null : sqlTime(Math.max(0, ageMs - ms.minutes(1)))
        );
      }
    }
  });
  insert();
}

function setupAnalyticsEvents(db: Database): void {
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      country TEXT NOT NULL,
      device TEXT NOT NULL,
      referrer TEXT,
      landing_path TEXT NOT NULL,
      converted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      type TEXT NOT NULL,
      path TEXT NOT NULL,
      duration_ms INTEGER,
      props TEXT
    );
    CREATE TABLE daily_rollups (
      day TEXT PRIMARY KEY,
      page_views INTEGER NOT NULL,
      sessions INTEGER NOT NULL,
      conversions INTEGER NOT NULL,
      revenue_cents INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX idx_events_session ON events(session_id);
    CREATE INDEX idx_events_ts_type ON events(ts, type);
    CREATE VIEW v_top_paths AS SELECT path, count(*) AS views FROM events WHERE type = 'page_view' GROUP BY path ORDER BY views DESC;
  `);
  const next = rng('d1:analytics-events');
  const paths = ['/', '/collections/winter-sale', '/collections/knitwear', '/products/fisherman-sweater', '/products/harbour-parka', '/cart', '/checkout', '/search', '/account/orders', '/shipping'];
  const referrers = [null, null, 'https://search.example/', 'https://social.example/post/1842', 'https://newsletter.northwind.example/2026-12', 'https://docs.northwind.example/'];
  const insert = db.transaction(() => {
    const session = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)');
    const event = db.prepare('INSERT INTO events (ts, session_id, type, path, duration_ms, props) VALUES (?, ?, ?, ?, ?, ?)');
    for (let s = 0; s < 160; s++) {
      const id = hex(`analytics-session:${s}`, 20);
      const startAgo = ms.minutes(5) + next() * ms.days(14);
      const converted = next() < 0.11;
      session.run(id, sqlTime(startAgo), pick(next, COUNTRIES), pick(next, ['mobile', 'mobile', 'desktop', 'tablet']), pick(next, referrers), pick(next, paths.slice(0, 5)), converted ? 1 : 0);
      const steps = 2 + Math.floor(next() * 7);
      for (let e = 0; e < steps; e++) {
        const type = e === steps - 1 && converted ? 'purchase' : next() < 0.75 ? 'page_view' : pick(next, ['add_to_cart', 'search', 'click']);
        const path = type === 'purchase' ? '/checkout' : pick(next, paths);
        event.run(
          sqlTime(Math.max(0, startAgo - e * ms.minutes(0.4 + next() * 3))),
          id,
          type,
          path,
          type === 'page_view' ? 400 + Math.floor(next() * 90_000) : null,
          type === 'search' ? JSON.stringify({ query: pick(next, ['wool scarf', 'parka', 'gift', 'mug']), results: Math.floor(next() * 40) }) : type === 'purchase' ? JSON.stringify({ valueCents: 2_000 + Math.floor(next() * 30_000) }) : null
        );
      }
    }
    const rollup = db.prepare('INSERT INTO daily_rollups VALUES (?, ?, ?, ?, ?)');
    for (let d = 1; d <= 30; d++) {
      const sessions = 1_800 + Math.floor(next() * 1_400);
      const conversions = Math.floor(sessions * (0.018 + next() * 0.02));
      rollup.run(isoAgo(ms.days(d)).slice(0, 10), Math.floor(sessions * (3.1 + next())), sessions, conversions, conversions * (5_500 + Math.floor(next() * 3_000)));
    }
  });
  insert();
}

function setupPressCms(db: Database): void {
  db.exec(`
    CREATE TABLE authors (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL, bio TEXT);
    CREATE TABLE articles (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      author_id INTEGER NOT NULL REFERENCES authors(id),
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'review', 'published', 'archived')),
      excerpt TEXT,
      body TEXT NOT NULL,
      published_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE article_tags (
      article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (article_id, tag_id)
    ) WITHOUT ROWID;
    CREATE TABLE media (id INTEGER PRIMARY KEY, article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL, r2_key TEXT NOT NULL, alt TEXT, width INTEGER, height INTEGER);
    CREATE INDEX idx_articles_status_published ON articles(status, published_at DESC);
  `);
  const next = rng('d1:press-cms');
  const authors = [['lena', 'Lena'], ['tomas', 'Tomas'], ['ivy', 'Ivy'], ['sol', 'Sol'], ['guest', 'Guest desk']] as const;
  const titles = ['Paper Gardens opens in spring', 'Notes from the harbour', 'How we light a room with one lamp', 'A studio move, in pictures', 'Winter light and long exposures', 'Print sale: the small formats', 'Behind the series: Salt Roads', 'Open studio evening', 'Working with archives', 'Colour notes for the new book', 'Workshop dates', 'The year in contact sheets'];
  const tags = ['news', 'exhibition', 'process', 'print', 'studio', 'workshop', 'book', 'archive', 'series', 'press'];
  const paragraph = 'We spent most of the season working slowly: one location, a handful of frames per evening, and a lot of waiting for the light to settle. The pictures in this set are the ones that survived the edit. ';
  const insert = db.transaction(() => {
    const author = db.prepare('INSERT INTO authors VALUES (?, ?, ?, ?, ?)');
    authors.forEach(([slug, name], i) => author.run(i + 1, slug, name, `${slug}@aurora-studio.example`, i === 4 ? null : `${name} writes about photography and studio practice.`));
    const tag = db.prepare('INSERT INTO tags VALUES (?, ?)');
    tags.forEach((name, i) => tag.run(i + 1, name));
    const article = db.prepare('INSERT INTO articles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const link = db.prepare('INSERT OR IGNORE INTO article_tags VALUES (?, ?)');
    const media = db.prepare('INSERT INTO media (article_id, r2_key, alt, width, height) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 26; i++) {
      const title = i < titles.length ? titles[i]! : `${pick(next, titles)} (part ${Math.floor(i / titles.length) + 1}.${i % titles.length})`;
      const slug = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${i + 1}`;
      const status = i < 3 ? 'draft' : i < 5 ? 'review' : i > 22 ? 'archived' : 'published';
      const age = ms.days(2 + i * 11 + next() * 6);
      article.run(i + 1, slug, title, 1 + Math.floor(next() * authors.length), status, `${paragraph.slice(0, 96)}...`, paragraph.repeat(3 + Math.floor(next() * 9)).trim(), status === 'published' || status === 'archived' ? sqlTime(age) : null, sqlTime(Math.max(0, age - ms.days(next() * 2))));
      link.run(i + 1, 1 + Math.floor(next() * tags.length));
      link.run(i + 1, 1 + Math.floor(next() * tags.length));
      if (i % 2 === 0) media.run(i + 1, `photos/2026/${slug}/cover.jpg`, `Cover image for ${title}`, 2400, 1600);
    }
  });
  insert();
}

const D1_SETUPS: Record<string, { createdDaysAgo: number; setup: (db: Database) => void }> = {
  'orders-db': { createdDaysAgo: 212, setup: setupOrdersDb },
  'analytics-events': { createdDaysAgo: 96, setup: setupAnalyticsEvents },
  'press-cms': { createdDaysAgo: 301, setup: setupPressCms },
};

export function seedD1Databases(account: DemoAccount): D1DatabaseSeed[] {
  return catalogFor(account).d1.map((db) => {
    const seed = D1_SETUPS[db.name];
    return { uuid: db.uuid, name: db.name, createdAt: isoAgo(ms.days(seed?.createdDaysAgo ?? 30)), setup: seed?.setup ?? (() => undefined) };
  });
}

// =======================================================================================
// R2
// =======================================================================================

export interface R2ObjectSeed {
  key: string;
  size: number;
  contentType: string;
  /** Hours before the demo started. */
  hoursAgo: number;
  storageClass?: 'Standard' | 'InfrequentAccess';
  cacheControl?: string;
  customMetadata?: Record<string, string>;
}

export interface R2BucketSeed {
  name: string;
  createdDaysAgo: number;
  location: string;
  storageClass: 'Standard' | 'InfrequentAccess';
  objects: R2ObjectSeed[];
  customDomains: Array<{ zone: string; hostname: string }>;
  managedDomainEnabled: boolean;
  cors: unknown[] | null;
  lifecycle: unknown[];
  lock: unknown[];
  /** Event notification rules, keyed by queue name. */
  notifications: Array<{ queue: string; rules: Array<{ actions: string[]; prefix?: string; suffix?: string; description?: string }> }>;
}

const MIB = 1024 * 1024;
const DEFAULT_MULTIPART_RULE = {
  id: 'Default Multipart Abort Rule',
  enabled: true,
  conditions: { prefix: '' },
  abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604_800 } },
};

function assetObjects(): R2ObjectSeed[] {
  const next = rng('r2:northwind-assets');
  const out: R2ObjectSeed[] = [
    { key: 'robots.txt', size: 112, contentType: 'text/plain', hoursAgo: 2_100 },
    { key: 'favicon.ico', size: 15_086, contentType: 'image/x-icon', hoursAgo: 4_300, cacheControl: 'public, max-age=604800' },
    { key: 'manifest.webmanifest', size: 642, contentType: 'application/manifest+json', hoursAgo: 900 },
    { key: 'css/app.4f9c21.css', size: 84_212, contentType: 'text/css', hoursAgo: 52, cacheControl: 'public, max-age=31536000, immutable' },
    { key: 'css/app.4f9c21.css.map', size: 301_448, contentType: 'application/json', hoursAgo: 52 },
    { key: 'css/print.css', size: 3_904, contentType: 'text/css', hoursAgo: 1_400 },
    { key: 'js/app.9be07d.js', size: 412_880, contentType: 'text/javascript', hoursAgo: 52, cacheControl: 'public, max-age=31536000, immutable' },
    { key: 'js/vendor.11c3aa.js', size: 1_238_114, contentType: 'text/javascript', hoursAgo: 380, cacheControl: 'public, max-age=31536000, immutable' },
    { key: 'js/checkout.77e0b2.js', size: 96_330, contentType: 'text/javascript', hoursAgo: 52 },
    { key: 'fonts/northwind-sans-regular.woff2', size: 48_220, contentType: 'font/woff2', hoursAgo: 6_100, cacheControl: 'public, max-age=31536000, immutable' },
    { key: 'fonts/northwind-sans-medium.woff2', size: 49_004, contentType: 'font/woff2', hoursAgo: 6_100, cacheControl: 'public, max-age=31536000, immutable' },
    { key: 'fonts/northwind-serif-italic.woff2', size: 61_876, contentType: 'font/woff2', hoursAgo: 6_100 },
    { key: 'catalog/2026/winter-lookbook.pdf', size: 18 * MIB + 40_212, contentType: 'application/pdf', hoursAgo: 700, customMetadata: { 'uploaded-by': 'jordan@northwind.example', campaign: 'winter-2026' } },
    { key: 'catalog/2026/wholesale-price-list.pdf', size: 842_110, contentType: 'application/pdf', hoursAgo: 310, customMetadata: { 'uploaded-by': 'riley@northwind.example', confidential: 'true' } },
    { key: 'catalog/2025/autumn-lookbook.pdf', size: 16 * MIB + 9_114, contentType: 'application/pdf', hoursAgo: 9_800, storageClass: 'InfrequentAccess' },
    { key: 'video/hero/harbour-loop-1080p.mp4', size: 46 * MIB + 77_120, contentType: 'video/mp4', hoursAgo: 1_240 },
    { key: 'video/hero/harbour-loop-poster.jpg', size: 212_044, contentType: 'image/jpeg', hoursAgo: 1_240 },
    {
      key: 'images/campaigns/2026/winter-sale/landing-page/hero/desktop/3840x1600/northwind-winter-sale-hero-harbour-parka-forest-green-model-walking-on-pier-at-dusk-final-v7-retouched.webp',
      size: 1_904_322,
      contentType: 'image/webp',
      hoursAgo: 190,
      customMetadata: { photographer: 'Aurora Studio', license: 'internal-campaign-use' },
    },
  ];
  for (const sku of ['nw-1001', 'nw-1014', 'nw-1017', 'nw-2040', 'nw-2203', 'nw-3310', 'nw-4102', 'nw-5008']) {
    for (const variant of ['main', 'detail', 'worn']) {
      for (const width of [640, 1280]) {
        out.push({
          key: `images/products/${sku}/${variant}-${width}.webp`,
          size: Math.floor((width === 640 ? 38_000 : 131_000) * (0.7 + next() * 0.7)),
          contentType: 'image/webp',
          hoursAgo: 100 + Math.floor(next() * 4_000),
          cacheControl: 'public, max-age=2592000',
        });
      }
    }
  }
  for (const banner of ['holiday-shipping', 'winter-sale', 'new-knitwear', 'gift-guide']) {
    out.push({ key: `images/banners/${banner}.avif`, size: 60_000 + Math.floor(next() * 160_000), contentType: 'image/avif', hoursAgo: 30 + Math.floor(next() * 600) });
  }
  return out;
}

function backupObjects(): R2ObjectSeed[] {
  const next = rng('r2:northwind-backups');
  const out: R2ObjectSeed[] = [];
  for (let day = 0; day < 9; day++) {
    const date = isoAgo(ms.days(day)).slice(0, 10);
    out.push({ key: `daily/${date}/orders-db.sql.gz`, size: Math.floor((310 + next() * 40) * MIB), contentType: 'application/gzip', hoursAgo: day * 24 + 3, customMetadata: { 'created-by': 'nightly-reports', rows: String(236 + day) } });
    out.push({ key: `daily/${date}/analytics-events.sql.gz`, size: Math.floor((120 + next() * 30) * MIB), contentType: 'application/gzip', hoursAgo: day * 24 + 3 });
    out.push({ key: `daily/${date}/manifest.json`, size: 512 + Math.floor(next() * 200), contentType: 'application/json', hoursAgo: day * 24 + 3 });
  }
  for (let week = 1; week <= 6; week++) {
    const date = isoAgo(ms.days(week * 7 + 2)).slice(0, 10);
    out.push({ key: `weekly/${date}/full-export.tar.zst`, size: Math.floor((1_400 + next() * 500) * MIB), contentType: 'application/zstd', hoursAgo: (week * 7 + 2) * 24, storageClass: 'InfrequentAccess' });
  }
  out.push({ key: 'README.txt', size: 684, contentType: 'text/plain', hoursAgo: 5_000 });
  return out;
}

function logObjects(): R2ObjectSeed[] {
  const next = rng('r2:northwind-logs');
  const out: R2ObjectSeed[] = [];
  for (let day = 0; day < 4; day++) {
    const [year, month, date] = isoAgo(ms.days(day)).slice(0, 10).split('-');
    for (let hour = 0; hour < 24; hour += 2) {
      if (day === 0 && hour > new Date().getUTCHours()) continue;
      out.push({
        key: `http/${year}/${month}/${date}/${String(hour).padStart(2, '0')}00-${hex(`log:${day}:${hour}`, 8)}.log.gz`,
        size: Math.floor((0.4 + next() * 3) * MIB),
        contentType: 'application/gzip',
        hoursAgo: day * 24 + (23 - hour),
      });
    }
  }
  out.push({ key: 'firewall/_schema.json', size: 2_210, contentType: 'application/json', hoursAgo: 2_000 });
  return out;
}

function mediaObjects(): R2ObjectSeed[] {
  const next = rng('r2:aurora-media');
  const out: R2ObjectSeed[] = [
    { key: 'press-kit.zip', size: 84 * MIB + 3_300, contentType: 'application/zip', hoursAgo: 800, customMetadata: { version: '2026-11' } },
    { key: 'video/showreel-2026.mp4', size: 412 * MIB, contentType: 'video/mp4', hoursAgo: 1_900 },
    { key: 'video/showreel-2026-teaser.mp4', size: 22 * MIB + 5_000, contentType: 'video/mp4', hoursAgo: 1_900 },
    { key: 'index.json', size: 4_402, contentType: 'application/json', hoursAgo: 26 },
  ];
  for (const series of ['harbour-lights', 'paper-gardens', 'salt-roads']) {
    for (let i = 1; i <= 6; i++) {
      out.push({ key: `photos/2026/${series}/${String(i).padStart(2, '0')}.jpg`, size: Math.floor((1.2 + next() * 2.4) * MIB), contentType: 'image/jpeg', hoursAgo: 200 + Math.floor(next() * 5_000), cacheControl: 'public, max-age=86400' });
    }
    out.push({ key: `photos/2026/${series}/contact-sheet.pdf`, size: Math.floor((3 + next() * 5) * MIB), contentType: 'application/pdf', hoursAgo: 900 });
  }
  return out;
}

const R2_SEEDS: Record<string, Omit<R2BucketSeed, 'name' | 'customDomains'>> = {
  'northwind-assets': {
    createdDaysAgo: 420,
    location: 'WEUR',
    storageClass: 'Standard',
    objects: assetObjects(),
    managedDomainEnabled: false,
    cors: [
      {
        id: 'storefront',
        allowed: { origins: ['https://northwind-shop.example', 'https://www.northwind-shop.example'], methods: ['GET', 'HEAD'], headers: ['range', 'if-none-match'] },
        exposeHeaders: ['etag', 'content-length'],
        maxAgeSeconds: 86_400,
      },
      { id: 'docs-embeds', allowed: { origins: ['https://docs.northwind.example'], methods: ['GET'] }, maxAgeSeconds: 3_600 },
    ],
    lifecycle: [
      DEFAULT_MULTIPART_RULE,
      { id: 'archive-old-catalogues', enabled: true, conditions: { prefix: 'catalog/' }, storageClassTransitions: [{ condition: { type: 'Age', maxAge: 15_552_000 }, storageClass: 'InfrequentAccess' }] },
    ],
    lock: [],
    notifications: [],
  },
  'northwind-backups': {
    createdDaysAgo: 388,
    location: 'EEUR',
    storageClass: 'InfrequentAccess',
    objects: backupObjects(),
    managedDomainEnabled: false,
    cors: null,
    lifecycle: [
      DEFAULT_MULTIPART_RULE,
      { id: 'expire-daily-backups', enabled: true, conditions: { prefix: 'daily/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 7_776_000 } } },
      { id: 'expire-weekly-exports', enabled: false, conditions: { prefix: 'weekly/' }, deleteObjectsTransition: { condition: { type: 'Date', date: isoAgo(-ms.days(200)) } } },
    ],
    lock: [
      { id: 'retain-daily-30d', enabled: true, prefix: 'daily/', condition: { type: 'Age', maxAgeSeconds: 2_592_000 } },
      { id: 'legal-hold-weekly', enabled: true, prefix: 'weekly/', condition: { type: 'Indefinite' } },
    ],
    notifications: [],
  },
  'northwind-logs': {
    createdDaysAgo: 140,
    location: 'WEUR',
    storageClass: 'Standard',
    objects: logObjects(),
    managedDomainEnabled: false,
    cors: null,
    lifecycle: [DEFAULT_MULTIPART_RULE, { id: 'expire-http-logs', enabled: true, conditions: { prefix: 'http/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 1_209_600 } } }],
    lock: [],
    notifications: [{ queue: 'r2-log-events', rules: [{ actions: ['PutObject', 'CompleteMultipartUpload'], prefix: 'http/', suffix: '.log.gz', description: 'Index new HTTP log batches' }] }],
  },
  'aurora-media': {
    createdDaysAgo: 260,
    location: 'WEUR',
    storageClass: 'Standard',
    objects: mediaObjects(),
    managedDomainEnabled: true,
    cors: [{ id: 'portfolio', allowed: { origins: ['https://aurora-studio.example', 'https://www.aurora-studio.example'], methods: ['GET', 'HEAD'] }, maxAgeSeconds: 600 }],
    lifecycle: [DEFAULT_MULTIPART_RULE],
    lock: [],
    notifications: [],
  },
};

export function seedR2Buckets(account: DemoAccount): R2BucketSeed[] {
  return catalogFor(account).r2.map((bucket) => {
    const seed = R2_SEEDS[bucket.name];
    return {
      name: bucket.name,
      customDomains: bucket.domains,
      createdDaysAgo: seed?.createdDaysAgo ?? 30,
      location: seed?.location ?? 'WEUR',
      storageClass: seed?.storageClass ?? 'Standard',
      objects: seed?.objects ?? [],
      managedDomainEnabled: seed?.managedDomainEnabled ?? false,
      cors: seed?.cors ?? null,
      lifecycle: seed?.lifecycle ?? [DEFAULT_MULTIPART_RULE],
      lock: seed?.lock ?? [],
      notifications: seed?.notifications ?? [],
    };
  });
}

/** Queues of an account (targets of R2 event notifications). */
export function seedQueues(account: DemoAccount): Array<{ queue_id: string; queue_name: string; created_on: string; modified_on: string }> {
  const names = account.key === 'northwind' ? ['r2-log-events', 'order-events'] : account.key === 'aurora' ? ['media-ingest'] : [];
  return names.map((name, i) => ({
    queue_id: hex(`queue:${account.key}:${name}`),
    queue_name: name,
    created_on: isoAgo(ms.days(120 - i * 30)),
    modified_on: isoAgo(ms.days(20 - i * 5)),
  }));
}
