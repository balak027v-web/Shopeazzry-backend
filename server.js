/**
 * ShopEazzy backend
 * A small Express API that serves the product catalog and accepts orders.
 *
 * Run locally:
 *   npm install
 *   npm start
 *
 * The server listens on PORT (default 4000) and stores orders in
 * data/orders.json so they survive a restart. This is intentionally
 * simple (file-based storage, no auth) so it's easy to read and extend —
 * swap the storage layer for a real database (Postgres, MongoDB, etc.)
 * when you're ready to go to production.
 */

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

// Stripe is optional: the server still runs fine without a key, it just
// can't create real checkout sessions until STRIPE_SECRET_KEY is set.
const stripeKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeKey ? require("stripe")(stripeKey) : null;

const app = express();
const PORT = process.env.PORT || 4000;

const PRODUCTS_PATH = path.join(__dirname, "data", "products.json");
const ORDERS_PATH = path.join(__dirname, "data", "orders.json");
const DELIVERY_FEE = 15;
const FREE_DELIVERY_ABOVE = 199;

app.use(cors());
app.use(express.json());

// ---------- helpers ----------
function loadProducts() {
  return JSON.parse(fs.readFileSync(PRODUCTS_PATH, "utf-8"));
}

function loadOrders() {
  if (!fs.existsSync(ORDERS_PATH)) return [];
  return JSON.parse(fs.readFileSync(ORDERS_PATH, "utf-8"));
}

function saveOrders(orders) {
  fs.writeFileSync(ORDERS_PATH, JSON.stringify(orders, null, 2));
}

function generateOrderNumber() {
  return "SE" + Math.floor(100000 + Math.random() * 899999);
}

// ---------- routes: health ----------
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
    const needle = q.toLowerCase();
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

// ---------- routes: payments ----------

// POST /api/create-checkout-session
// body: { items: [{ id, qty }] }
// Returns { url } — redirect the browser there to open Stripe's hosted
// checkout page. Requires STRIPE_SECRET_KEY to be set in backend/.env
// (copy backend/.env.example to backend/.env and fill in your key).
app.post("/api/create-checkout-session", async (req, res) => {
  if (!stripe) {
    return res.status(501).json({
      error: "Stripe is not configured on this server. Set STRIPE_SECRET_KEY in backend/.env (see .env.example) to enable card payments.",
    });
  }

  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "No items provided" });
  }

  const products = loadProducts();
  const lineItems = [];

  for (const line of items) {
    const product = products.find((p) => p.id === Number(line.id));
    if (!product) continue;
    const qty = Number(line.qty) || 0;
    if (qty <= 0) continue;
    lineItems.push({
      price_data: {
        currency: "inr",
        product_data: { name: `${product.name} (${product.unit})` },
        unit_amount: Math.round(product.price * 100), // paise
      },
      quantity: qty,
    });
  }

  if (lineItems.length === 0) {
    return res.status(400).json({ error: "No valid items in cart" });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      success_url: process.env.FRONTEND_SUCCESS_URL || "http://localhost:5500/index.html?payment=success",
      cancel_url: process.env.FRONTEND_CANCEL_URL || "http://localhost:5500/index.html?payment=cancelled",
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error("Stripe session error:", err.message);
    res.status(500).json({ error: "Could not create checkout session" });
  }
});

// ---------- routes: orders ----------

// POST /api/orders
// body: { items: [{ id, qty }], customer: { name, phone, pincode, address }, slot, paymentMethod }
app.post("/api/orders", (req, res) => {
  const { items, customer, slot, paymentMethod } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Order must include at least one item" });
  }
  if (!customer || !customer.name || !customer.phone || !customer.address) {
    return res.status(400).json({ error: "Customer name, phone and address are required" });
  }

  const products = loadProducts();
  let itemTotal = 0;
  const lineItems = [];

  for (const line of items) {
    const product = products.find((p) => p.id === Number(line.id));
    if (!product) {
      return res.status(400).json({ error: `Unknown product id: ${line.id}` });
    }
    const qty = Number(line.qty) || 0;
    if (qty <= 0) {
      return res.status(400).json({ error: `Invalid quantity for product id: ${line.id}` });
    }
    itemTotal += product.price * qty;
    lineItems.push({
      id: product.id,
      name: product.name,
      unit: product.unit,
      price: product.price,
      qty,
      lineTotal: product.price * qty,
    });
  }

  const deliveryFee = itemTotal >= FREE_DELIVERY_ABOVE ? 0 : DELIVERY_FEE;
  const grandTotal = itemTotal + deliveryFee;

  const order = {
    orderNumber: generateOrderNumber(),
    createdAt: new Date().toISOString(),
    status: "placed",
    items: lineItems,
    itemTotal,
    deliveryFee,
    grandTotal,
    customer,
    slot: slot || "express",
    paymentMethod: paymentMethod || "cod",
  };

  const orders = loadOrders();
  orders.push(order);
  saveOrders(orders);

  res.status(201).json(order);
});

// GET /api/orders/:orderNumber
app.get("/api/orders/:orderNumber", (req, res) => {
  const orders = loadOrders();
  const order = orders.find((o) => o.orderNumber === req.params.orderNumber);
  if (!order) return res.status(404).json({ error: "Order not found" });
  res.json(order);
});

// GET /api/orders  (admin/listing use — no auth here, add before production use)
app.get("/api/orders", (req, res) => {
  const orders = loadOrders();
  res.json({ count: orders.length, orders });
});

app.listen(PORT, () => {
  console.log(`ShopEazzy backend running on http://localhost:${PORT}`);
});
