const {accounts,validStreet} = require("./accounts");
const cliLocked = require.main === module && process.argv.includes("--checkout-disabled");
if (!cliLocked) require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

function createServer({ upiProvider = null, identify, now = Date.now, postgres } = {}) {
  const lockedStart = cliLocked || !!postgres;
  const project = process.env.FIREBASE_PROJECT_ID;
  identify ??= require("./firebase")(project);
  const app = express();
  app.disable("x-powered-by");
  const PORT = Number(process.env.PORT ?? 4000);
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error("Invalid PORT");

  const PRODUCTS_PATH = path.join(__dirname, "data", "products.json");
  const DELIVERY_FEE = 15;
  const FREE_DELIVERY_ABOVE = 199;

  const production = process.env.NODE_ENV === "production";
  if (lockedStart && (!production || process.env.CHECKOUT_MODE !== "disabled" ||
      process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET)) {
    throw new Error("Require production, disabled checkout and no payment secrets");
  }
  const storefronts = ["https://shopeazzy.com", "https://www.shopeazzy.com"];
  if (!production) storefronts.push(/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/);
  app.use(cors({ origin: storefronts, methods: lockedStart && !project ? ["GET", "HEAD", "POST"] : ["GET", "POST", "PUT", "DELETE"] }));
  if (lockedStart) {
    // Explicit Firebase opt-in adds authenticated account routes only.
    app.use((req,res,next) => {
      res.set("X-Content-Type-Options","nosniff");
      res.set("Cache-Control","no-store");
      if (project && /^\/api\/account(?:\/|$)/.test(req.path)) return next();
      if (["GET","HEAD"].includes(req.method) &&
          /^\/api\/(health|checkout|categories|products(?:\/\d+)?)$/.test(req.path)) return next();
      if (req.method === "POST" && ["/api/serviceability","/api/delivery-slots"].includes(req.path)) return next();
      if (["/api/orders","/api/create-checkout-session","/api/quote"].includes(req.path))
        return res.status(503).json({error:"checkout_disabled"});
      return res.sendStatus(404);
    });
  }
  const frontend = production ? storefronts[0] : "http://localhost:5500";

  const { DatabaseSync } = require("node:sqlite");
  const { randomUUID } = require("node:crypto");
  const mode = process.env.CHECKOUT_MODE || "disabled";
  const dbPath = process.env.ORDER_DB_PATH || path.join(__dirname, "data", "test.sqlite");
  if (!postgres && production && !path.isAbsolute(process.env.ORDER_DB_PATH || "")) {
    throw new Error("Set ORDER_DB_PATH to an absolute file on a persistent volume");
  }
  if (!["disabled", "stripe-test", "simulate", "upi-test", "cod-test"].includes(mode) ||
      (mode === "simulate" && production)) throw new Error("Unsafe checkout mode");
  const key = process.env.STRIPE_SECRET_KEY;
  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (key && !key.startsWith("sk_test_")) throw new Error("Only Stripe test keys allowed");
  if (mode === "stripe-test" && (!key || !signingSecret)) throw new Error("Missing Stripe test configuration");
  const stripe = mode === "stripe-test" ? require("stripe")(key) : null;
  function returnUrl(name, result) {
    const url = new URL(process.env[name] || frontend + "/index.html");
    if (!storefronts.includes(url.origin) && url.origin !== frontend) throw new Error("Unexpected return origin");
    url.searchParams.set("payment", result);
    return url.href;
  }
  const success = lockedStart ? null : returnUrl("FRONTEND_SUCCESS_URL", "success");
  const cancel = lockedStart ? null : returnUrl("FRONTEND_CANCEL_URL", "cancelled");
  if (!postgres && lockedStart && process.env.REQUIRE_EXISTING_DB === "1") {
    // After the initial bootstrap do not silently create a new store on a missing mount.
    require("./sqlite-maintenance").verify(dbPath);
  }
  const db = postgres || new DatabaseSync(dbPath);
  if (!postgres) db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS test_orders (
      id TEXT PRIMARY KEY, method TEXT NOT NULL, amount INTEGER NOT NULL,
      details TEXT NOT NULL, session TEXT UNIQUE, status TEXT NOT NULL
    )`);
  const lookup = db.prepare("SELECT * FROM test_orders WHERE id=?");
  const stock = postgres?.stock || require("./inventory")(db, JSON.parse(fs.readFileSync(PRODUCTS_PATH, "utf-8")),
    now, Number(process.env.HOLD_MINUTES || 30) * 60000);
  const loadProducts = stock.products;
  const ready = db.prepare("SELECT 1 FROM inventory LIMIT 1");
  app.get("/api/health", async (req,res) => {
    res.set("Cache-Control","no-store");
    try {
      if (await ready.get()) return res.json({status:"ok",time:new Date().toISOString()});
    } catch { /* Do not disclose SQLite errors or storage paths. */ }
    res.status(503).json({status:"unavailable"});
  });
  app.use((req, res, next) => {
    if (!postgres) stock.recover();
    next();
  });

  // Express 4 needs rejected promises forwarded to the error handler.
  const routes = {};
  for (const method of ["get","post","put","delete","use"]) {
    routes[method] = (url,...handlers) => app[method](url,...handlers.map(handler =>
      (req,res,next) => Promise.resolve(handler(req,res,next)).catch(next)));
  }

  // ---------- routes: products ----------

  // GET /api/products?category=fruits&q=milk
  routes.get("/api/products", async (req, res) => {
    const { category, q } = req.query;
    let products = await loadProducts();

    if (category) {
      products = products.filter((p) => p.cat === category);
    }
    if (q) {
      const needle = String(q).toLowerCase();
      products = products.filter((p) => p.name.toLowerCase().includes(needle));
    }

    res.json({ count: products.length, products });
  });

  // GET /api/products/:id
  routes.get("/api/products/:id", async (req, res) => {
    const products = await loadProducts();
    const product = products.find((p) => p.id === Number(req.params.id));
    if (!product) return res.status(404).json({ error: "Product not found" });
    res.json(product);
  });

  // GET /api/categories
  routes.get("/api/categories", async (req, res) => {
    const products = await loadProducts();
    const categories = [...new Set(products.map((p) => p.cat))];
    res.json({ categories });
  });

  const upi = require("./upi")(app, ["upi-test", "stripe-test"].includes(mode) ? upiProvider : null, lookup, stock.settle);
  if (mode === "upi-test" && !upi) throw new Error("Missing UPI sandbox adapter");
  if (!postgres) db.exec(`CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, order_id TEXT, kind TEXT, message TEXT, created_at TEXT
  )`);

  // Verify the exact bytes before any JSON parser touches them.
  app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), (req, res) => {
    if (!stripe) return res.sendStatus(404);
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get("stripe-signature"), signingSecret);
    } catch {
      return res.sendStatus(400);
    }
    const session = event.data?.object;
    if (event.livemode !== false || session?.livemode !== false) return res.sendStatus(400);
    const outcomes = {
      "checkout.session.completed": "paid",
      "checkout.session.async_payment_succeeded": "paid",
      "checkout.session.async_payment_failed": "failed",
      "checkout.session.expired": "expired"
    };
    const next = outcomes[event.type];
    if (!Object.hasOwn(outcomes, event.type)) return res.sendStatus(204);
    const row = lookup.get(session.client_reference_id || "");
    if (!row || row.method !== "card" || !row.session || row.session !== session.id ||
        session.currency !== "inr" || session.amount_total !== row.amount ||
        session.mode !== "payment") return res.sendStatus(400);
    if (next !== "paid" || session.payment_status === "paid") stock.settle(next, row.id);
    res.sendStatus(204);
  });

  app.use(express.json({ limit: "16kb" }));
  app.get("/api/checkout", (req, res) => res.json({ mode, upi: Boolean(upi), upiOrigin: upi ? upiProvider.checkoutOrigin : null }));

  // A partially malformed list is a configuration error, never a wildcard.
  function coverage(value) {
    const valid = /^[1-9]\d{5}$/;
    const pincode = typeof value === "string" ? value.trim() : "";
    if (!valid.test(pincode)) return { error: "invalid_pin" };
    const pins = (process.env.DELIVERY_PINCODES || "").split(",").map(pin => pin.trim());
    if (!pins.every(pin => valid.test(pin))) return { error: "coverage_unconfigured" };
    return { pincode, serviceable: pins.includes(pincode) };
  }

  const {resolveAddress,authenticate} = accounts(routes, db, identify, coverage);
  if (!lockedStart && !production) require("./admin")(app,db,stock,identify,now);
  const owned = require("./history")(routes,db,authenticate);

  function checkArea(req, res, next) {
    res.set("Cache-Control", "no-store");
    const result = coverage(req.body?.customer?.pincode);
    if (result.error) return res.status(result.error === "invalid_pin" ? 400 : 503).json(result);
    if (!result.serviceable) return res.status(400).json({error:"unsupported_pin"});
    next();
  }

  app.post("/api/serviceability", (req, res) => {
    res.set("Cache-Control", "no-store");
    const result = coverage(req.body?.pincode);
    if (result.error) return res.status(result.error === "invalid_pin" ? 400 : 503).json(result);
    res.json(result);
  });

  routes.post("/api/delivery-slots", async (req,res) => {
    res.set("Cache-Control","no-store");
    const result = coverage(req.body?.pincode);
    if (result.error) return res.status(result.error === "invalid_pin" ? 400 : 503).json(result);
    if (!result.serviceable) return res.status(400).json({error:"unsupported_pin"});
    res.json({pincode:result.pincode,slots:await stock.slots.available(result.pincode)});
  });

  function quote(body) {
    const { items, customer, slotId } = body || {};
    if (!Array.isArray(items) || !items.length || items.length > 100 ||
        typeof slotId !== "string" || !slotId || "scheduledFor" in body || "slot" in body) return;
    const contact = {};
    for (const field of ["name", "phone", "address", "pincode"]) {
      const value = customer?.[field];
      if (typeof value !== "string" || !value.trim() || value.length > 300) return;
      contact[field] = value.trim();
    }
    contact.phone = contact.phone.replace(/\s/g, "");
    if (!/^[6-9]\d{9}$/.test(contact.phone) || !validStreet(contact.address)) return;
    const products = loadProducts();
    const lines = [];
    let total = 0, savings = 0;
    for (const line of items) {
      const product = products.find(p => p.id === line?.id);
      if (!product || !Number.isInteger(line.qty) || line.qty < 1 || line.qty > product.stock || lines.some(p => p.id === line.id)) return;
      savings += (product.mrp - product.price) * line.qty;
      total += product.price * line.qty;
      lines.push({ ...product, qty: line.qty });
    }
    const deliveryFee = total >= FREE_DELIVERY_ABOVE ? 0 : DELIVERY_FEE;
    return { customer: contact, slotId, lines, savings, itemTotal: total, deliveryFee, grandTotal: total + deliveryFee,
      createdAt: new Date(now()).toISOString() };
  }

  app.post("/api/quote", resolveAddress, checkArea, (req, res) => {
    const details = quote(req.body);
    if (!details) return res.sendStatus(400);
    const { itemTotal, deliveryFee, savings, grandTotal } = details;
    const window = stock.slots.select(details.customer.pincode, details.slotId);
    res.json({itemTotal,deliveryFee,savings,grandTotal,window});
  });

  app.post(["/api/orders", "/api/create-checkout-session"],
    (req, res, next) => mode === "disabled" ? res.sendStatus(503) : next(),
    (req,res,next) => {
      if (["owner","ownerId","userId","customerId","orderId","orderNumber"].some(key =>
          Object.hasOwn(req.body || {},key) || Object.hasOwn(req.body?.customer || {},key)))
        return res.status(400).json({error:"invalid_order_fields"});
      next();
    },
    resolveAddress, checkArea, async (req, res, next) => {
    const method = req.body?.paymentMethod;
    const cod = req.path === "/api/orders";
    if (cod ? method !== "cod" : !["upi", "card"].includes(method)) return res.sendStatus(400);
    if (method === "upi" && mode !== "simulate" && !upi) return res.sendStatus(503);
    if (method === "card" && mode !== "simulate" && !stripe) return res.sendStatus(503);
    const id = randomUUID();
    let created = false;
    try {
      const token = stock.slots.attempt(req,res.locals.owner);
      const {previous,amount} = stock.create({
        id, method, token, expectedTotal:req.body.expectedTotal, owner:res.locals.owner,
        status:cod ? "test_cod" : mode === "simulate" ? "simulating" : "pending"
      }, () => quote(req.body));
      if (previous) return res.json(previous);
      created = true;
      if (cod) return res.status(201).json({ orderNumber: id, test: true });
      if (mode === "simulate") return res.json({ id, simulated: true });
      const session = method === "upi" ? await upi(id, amount, success, cancel) : await stripe.checkout.sessions.create({
        mode: "payment", payment_method_types: ["card"], client_reference_id: id,
        success_url: success, cancel_url: cancel,
        line_items: [{ quantity: 1, price_data: { currency: "inr", unit_amount: amount,
          product_data: { name: "ShopEazzy test basket including delivery" } } }]
      }, { idempotencyKey: id });
      if ((method === "card" && session.livemode !== false) || !session.url) throw new Error("Invalid test session");
      stock.recover();
      if (!stock.linkSession(id,session))
        return res.sendStatus(409);
      res.json({ id, url: session.url });
    } catch (error) {
      if (created) stock.settle("failed", id);
      next(error);
    }
  });

  // Record test support requests only. Never dispatch a refund.
  app.post("/api/checkout/:id/requests", authenticate, owned, (req, res) => {
    if (mode === "disabled") return res.sendStatus(503);
    const row = res.locals.order;
    const {kind, message} = req.body || {};
    if (!row) return res.sendStatus(404);
    if (!["support", "return", "refund"].includes(kind) || typeof message !== "string" ||
        !message.trim() || message.length > 500) return res.sendStatus(400);
    if (kind === "refund" && !["paid","simulated_paid"].includes(row.status)) return res.sendStatus(409);
    if (kind === "return" && !["paid","simulated_paid","test_cod"].includes(row.status)) return res.sendStatus(409);
    const id = randomUUID();
    db.prepare("INSERT INTO requests VALUES(?,?,?,?,?)")
      .run(id, row.id, kind, message.trim(), new Date().toISOString());
    res.status(201).json({id, test: true, status: "recorded"});
  });

  if (mode === "simulate") {
    app.post("/api/simulate/:id", authenticate, owned, (req, res) => {
      if (!["paid", "failed"].includes(req.body?.status)) return res.sendStatus(400);
      stock.settle("simulated_" + req.body.status, req.params.id);
      res.sendStatus(204);
    });
  }

  // Identity must come from a trusted adapter, never a client-supplied role.
  app.post("/api/operations/:id/:action", async (req,res,next) => {
    try {
      if (mode === "disabled") return res.sendStatus(503);
      const actor = await identify(req);
      if (!actor || typeof actor.id !== "string" || !actor.id) return res.sendStatus(401);
      const {id,action} = req.params;
      const roles = new Map([["dispatch","dispatch"],["deliver","dispatch"],
        ["cancel-cod","dispatch"],["approve-refund","refund"],["reject-refund","refund"]]);
      if (!roles.has(action) || actor.role !== roles.get(action)) return res.sendStatus(403);
      stock.decide(id,action,actor.id);
      res.sendStatus(204);
    } catch (error) { next(error); }
  });

  app.use((error, req, res, next) => {
    if (["slot_unavailable","slots_unconfigured","invalid_attempt","attempt_conflict","checkout_pending","attempt_closed"].includes(error.code))
      return res.status(error.status).json({error:error.code});
    res.sendStatus([400,409].includes(error.status) ? error.status : 500);
  });
  if (require.main === module) {
    const recovery = !postgres && setInterval(() => {
      try { stock.recover(); } catch { console.error("Stock recovery failed, retrying"); }
    }, 60000).unref();
    const host = production ? "0.0.0.0" : "127.0.0.1";
    const listener = app.listen(PORT, host, () => console.log(`ShopEazzy ${mode} on ${host}:${PORT}`));
    function shutdown() {
      clearInterval(recovery);
      listener.close(() => db.close());
    }
    process.once("SIGTERM",shutdown);
    process.once("SIGINT",shutdown);
  }
  return { app, db, stripe };
}
module.exports = createServer;
async function start() {
  if (process.env.DATABASE_URL === undefined) return createServer();
  if (!cliLocked || process.env.NODE_ENV !== "production" || process.env.CHECKOUT_MODE !== "disabled" ||
      process.env.ORDER_DB_PATH || process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET)
    throw Error("PostgreSQL requires locked production and no SQLite or payment configuration");
  const pg = require("./postgres");
  const pool = pg.poolFor(pg.connection(process.env.DATABASE_URL));
  try { createServer({postgres:await pg.open(pool)}); }
  catch {
    await pool.end();
    throw Error("PostgreSQL startup failed. Check connection, TLS, initialized schema and service settings.");
  }
}
if (require.main === module) start().catch(error=>{
  console.error(process.env.DATABASE_URL === undefined ? error.message : "Check PostgreSQL configuration, TLS, schema and locked start settings.");
  process.exitCode = 1;
});
