require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

function createServer({ upiProvider = null, identify = () => null, now = Date.now } = {}) {
  const app = express();
  const PORT = process.env.PORT || 4000;

  const PRODUCTS_PATH = path.join(__dirname, "data", "products.json");
  const DELIVERY_FEE = 15;
  const FREE_DELIVERY_ABOVE = 199;

  const production = process.env.NODE_ENV === "production";
  const storefronts = ["https://shopeazzy.com", "https://www.shopeazzy.com"];
  if (!production) storefronts.push(/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/);
  app.use(cors({ origin: storefronts, methods: ["GET", "POST"] }));
  const frontend = production ? storefronts[0] : "http://localhost:5500";

  const { DatabaseSync } = require("node:sqlite");
  const { randomUUID } = require("node:crypto");
  const mode = process.env.CHECKOUT_MODE || "disabled";
  const dbPath = process.env.ORDER_DB_PATH || path.join(__dirname, "data", "test.sqlite");
  if (production && !path.isAbsolute(process.env.ORDER_DB_PATH || "")) {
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
  const success = returnUrl("FRONTEND_SUCCESS_URL", "success");
  const cancel = returnUrl("FRONTEND_CANCEL_URL", "cancelled");
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS test_orders (
      id TEXT PRIMARY KEY, method TEXT NOT NULL, amount INTEGER NOT NULL,
      details TEXT NOT NULL, session TEXT UNIQUE, status TEXT NOT NULL
    )`);
  const lookup = db.prepare("SELECT * FROM test_orders WHERE id=?");
  const stock = require("./inventory")(db, JSON.parse(fs.readFileSync(PRODUCTS_PATH, "utf-8")),
    now, Number(process.env.HOLD_MINUTES || 30) * 60000);
  const loadProducts = stock.products;
  app.use((req, res, next) => {
    stock.recover();
    next();
  });

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", time: new Date().toISOString() });
  });

  // ---------- routes: products ----------

  // GET /api/products?category=fruits&q=milk
  app.get("/api/products", (req, res) => {
    const { category, q } = req.query;
    let products = loadProducts();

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
  app.get("/api/products/:id", (req, res) => {
    const products = loadProducts();
    const product = products.find((p) => p.id === Number(req.params.id));
    if (!product) return res.status(404).json({ error: "Product not found" });
    res.json(product);
  });

  // GET /api/categories
  app.get("/api/categories", (req, res) => {
    const products = loadProducts();
    const categories = [...new Set(products.map((p) => p.cat))];
    res.json({ categories });
  });

  const upi = require("./upi")(app, ["upi-test", "stripe-test"].includes(mode) ? upiProvider : null, lookup, stock.settle);
  if (mode === "upi-test" && !upi) throw new Error("Missing UPI sandbox adapter");
  db.exec(`CREATE TABLE IF NOT EXISTS requests (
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

  function quote(body) {
    const { items, customer, slot = "express" } = body || {};
    if (!Array.isArray(items) || !items.length || items.length > 100 ||
        !["express", "scheduled"].includes(slot)) return;
    const contact = {};
    for (const field of ["name", "phone", "address", "pincode"]) {
      const value = customer?.[field];
      if (typeof value !== "string" || !value.trim() || value.length > 300) return;
      contact[field] = value.trim();
    }
    contact.phone = contact.phone.replace(/\s/g, "");
    if (!/^[6-9]\d{9}$/.test(contact.phone) || !/^[1-9]\d{5}$/.test(contact.pincode)) return;
    const allowed = process.env.DELIVERY_PINCODES && process.env.DELIVERY_PINCODES.split(",").map(x => x.trim());
    if (allowed && !allowed.includes(contact.pincode)) return;
    const now = Date.now();
    const scheduled = Date.parse(body.scheduledFor);
    if (slot === "scheduled" && !(scheduled >= now + 30*60000 && scheduled <= now + 86400000)) return;
    const eta = new Date(slot === "scheduled" ? scheduled : now + 600000).toISOString();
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
    return { customer: contact, slot, eta, lines, savings, itemTotal: total, deliveryFee, grandTotal: total + deliveryFee,
      createdAt: new Date().toISOString() };
  }

  app.post("/api/quote", (req, res) => {
    const details = quote(req.body);
    if (!details) return res.sendStatus(400);
    const { itemTotal, deliveryFee, savings, grandTotal, eta } = details;
    res.json({ itemTotal, deliveryFee, savings, grandTotal, eta });
  });

  app.post(["/api/orders", "/api/create-checkout-session"], async (req, res, next) => {
    if (mode === "disabled") return res.sendStatus(503);
    const method = req.body?.paymentMethod;
    const cod = req.path === "/api/orders";
    if (cod ? method !== "cod" : !["upi", "card"].includes(method)) return res.sendStatus(400);
    if (method === "upi" && mode !== "simulate" && !upi) return res.sendStatus(503);
    if (method === "card" && mode !== "simulate" && !stripe) return res.sendStatus(503);
    const details = quote(req.body);
    if (!details) return res.sendStatus(400);
    if (req.body.expectedTotal !== details.grandTotal) return res.sendStatus(409);
    const id = randomUUID();
    const amount = details.grandTotal * 100;
    try {
      stock.create(id, method, amount, details, cod ? "test_cod" : mode === "simulate" ? "simulating" : "pending");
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
      if (!db.prepare("UPDATE test_orders SET session=? WHERE id=? AND status='pending'").run(session.id,id).changes)
        return res.sendStatus(409);
      res.json({ id, url: session.url });
    } catch (error) {
      stock.settle("failed", id);
      next(error);
    }
  });

  // Random capability ID. Never return customer details or allow enumeration.
  app.get("/api/checkout/:id", (req, res) => {
    const row = lookup.get(req.params.id);
    if (!row) return res.sendStatus(404);
    const flow = stock.get.get(row.id);
    const {slot, eta, grandTotal} = JSON.parse(row.details);
    res.set("Cache-Control", "no-store").json({
      status: row.status, test: true, slot, eta, grandTotal, delivery: flow?.dispatch || "legacy", refund: flow?.refund || "none"
    });
  });

  // Record test support requests only. Never dispatch a refund.
  app.post("/api/checkout/:id/requests", (req, res) => {
    if (mode === "disabled") return res.sendStatus(503);
    const row = lookup.get(req.params.id);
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
    app.post("/api/simulate/:id", (req, res) => {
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
    res.sendStatus([400,409].includes(error.status) ? error.status : 500);
  });
  if (require.main === module) {
    setInterval(() => {
      try { stock.recover(); } catch { console.error("Stock recovery failed, retrying"); }
    }, 60000).unref();
    const host = production ? "0.0.0.0" : "127.0.0.1";
    app.listen(PORT, host, () => console.log(`ShopEazzy ${mode} on ${host}:${PORT}`));
  }
  return { app, db, stripe };
}
module.exports = createServer;
if (require.main === module) createServer();
