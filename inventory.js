// All changes for one basket share a SQLite write lock. Never await inside it.
function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function conflict() {
  throw Object.assign(new Error("Inventory or workflow conflict"), {status:409});
}

function inventory(db, catalog, now, ttl) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 86400000) throw new Error("Invalid hold duration");
  transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS inventory (
      sku INTEGER PRIMARY KEY, on_hand INTEGER NOT NULL CHECK(on_hand >= 0),
      held INTEGER NOT NULL DEFAULT 0 CHECK(held BETWEEN 0 AND on_hand)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS customer_orders (
      order_id TEXT PRIMARY KEY REFERENCES test_orders(id),
      owner TEXT NOT NULL REFERENCES customers(id), settled_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS customer_history ON customer_orders(owner);
    CREATE TABLE IF NOT EXISTS fulfillment (
      id TEXT PRIMARY KEY REFERENCES test_orders(id), state TEXT NOT NULL,
      expires INTEGER, dispatch TEXT NOT NULL DEFAULT 'blocked',
      refund TEXT NOT NULL DEFAULT 'none'
    ) STRICT;
    CREATE INDEX IF NOT EXISTS due ON fulfillment(state, expires);
    CREATE TABLE IF NOT EXISTS decisions (
      order_id TEXT, actor TEXT, action TEXT, time INTEGER
    ) STRICT;`);
    db.exec(`CREATE TABLE IF NOT EXISTS admin_changes (
      seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, kind TEXT NOT NULL,
      target TEXT NOT NULL, previous INTEGER NOT NULL, value INTEGER NOT NULL,
      reason TEXT NOT NULL, time INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS change_lookup ON admin_changes(kind,target,seq);
    CREATE TABLE IF NOT EXISTS local_products (
      id INTEGER PRIMARY KEY REFERENCES inventory(sku), name TEXT NOT NULL, unit TEXT NOT NULL,
      cat TEXT NOT NULL, price INTEGER NOT NULL, mrp INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS product_prices (
      sku INTEGER PRIMARY KEY REFERENCES inventory(sku), price INTEGER NOT NULL CHECK(price>0)
    ) STRICT;`);
    require("./slots").migrate(db);
    const seed = db.prepare("INSERT INTO inventory(sku,on_hand) VALUES(?,?) ON CONFLICT(sku) DO NOTHING");
    for (const product of catalog) seed.run(product.id, product.stock);
    // Pre-inventory orders have no safe basis for reconstructing past stock.
    db.exec(`UPDATE test_orders SET status='expired' WHERE status IN ('pending','simulating')
      AND NOT EXISTS (SELECT 1 FROM fulfillment WHERE fulfillment.id=test_orders.id)`);
  });

  const slots = require("./slots").slots(db,now);
  const get = db.prepare("SELECT * FROM fulfillment WHERE id=?");
  const order = db.prepare("SELECT * FROM test_orders WHERE id=?");
  const reserve = db.prepare("UPDATE inventory SET held=held+? WHERE sku=? AND on_hand-held>=?");
  const release = db.prepare("UPDATE inventory SET held=held-?, on_hand=on_hand-? WHERE sku=?");
  const restore = db.prepare("UPDATE inventory SET on_hand=on_hand+? WHERE sku=?");

  function finish(id, status) {
    const record = get.get(id);
    if (record?.state !== "held") return false;
    if (record.expires <= now()) status = "expired";
    const sell = ["paid","simulated_paid","test_cod"].includes(status);
    for (const {id:sku, qty} of JSON.parse(order.get(id).details).lines) {
      if (!release.run(qty, sell ? qty : 0, sku).changes) conflict();
    }
    db.prepare("UPDATE fulfillment SET state=?,dispatch=? WHERE id=?")
      .run(sell ? "deducted" : "released", sell ? "ready" : "blocked", id);
    db.prepare("UPDATE test_orders SET status=? WHERE id=?").run(status,id);
    db.prepare("UPDATE delivery_bookings SET redirect=NULL WHERE order_id=?").run(id);
    if (status !== "test_cod") {
      db.prepare("UPDATE customer_orders SET settled_at=? WHERE order_id=?").run(now(),id);
    }
    return true;
  }

  const due = db.prepare("SELECT id FROM fulfillment WHERE state='held' AND expires<=?");
  function recover() {
    if (!due.get(now())) return;
    transaction(db, () => {
      for (const row of due.all(now())) finish(row.id,"expired");
    });
  }
  recover();

  function create({id,method,status,owner,token,expectedTotal}, buildQuote) {
    return transaction(db, () => {
      for (const row of due.all(now())) finish(row.id,"expired");
      const previous = slots.replay(token);
      if (previous) return {previous};
      const details = buildQuote();
      if (!details) throw Object.assign(new Error("Invalid basket"),{status:400});
      if (expectedTotal !== details.grandTotal) conflict();
      const amount = details.grandTotal * 100;
      details.window = slots.select(details.customer.pincode,details.slotId);
      const expiry = Math.min(now()+ttl,Date.parse(details.window.cutoff));
      for (const line of details.lines) {
        if (!reserve.run(line.qty,line.id,line.qty).changes) conflict();
      }
      db.prepare("INSERT INTO test_orders(id,method,amount,details,status) VALUES(?,?,?,?,?)")
        .run(id,method,amount,JSON.stringify(details),status);
      slots.reserve(id,details.window,token);
      if (owner) db.prepare("INSERT INTO customer_orders(order_id,owner) VALUES(?,?)").run(id,owner);
      db.prepare("INSERT INTO fulfillment(id,state,expires) VALUES(?,'held',?)").run(id,expiry);
      if (now() >= expiry) conflict();
      if (method === "cod") {
        finish(id,"test_cod");
        if (order.get(id).status !== "test_cod") conflict();
      }
      return {amount};
    });
  }

  function settle(status,id) {
    return transaction(db, () => {
      const row = order.get(id);
      const required = status.startsWith("simulated_") ? "simulating" : "pending";
      return row?.status === required && finish(id,status);
    });
  }

  function decide(id, action, actor) {
    transaction(db, () => {
      const row = get.get(id);
      if (!row || row.state !== "deducted" || row.refund === "approved") conflict();
      if (action === "cancel-cod" && row.dispatch === "ready" && order.get(id).method === "cod") {
        for (const line of JSON.parse(order.get(id).details).lines) restore.run(line.qty,line.id);
        db.prepare("UPDATE fulfillment SET state='restored',dispatch='cancelled' WHERE id=?").run(id);
        db.prepare("UPDATE test_orders SET status='cancelled' WHERE id=?").run(id);
      } else if (action === "dispatch" && row.dispatch === "ready") {
        db.prepare("UPDATE fulfillment SET dispatch='test_dispatched' WHERE id=?").run(id);
      } else if (action === "deliver" && row.dispatch === "test_dispatched") {
        db.prepare("UPDATE fulfillment SET dispatch='test_delivered' WHERE id=?").run(id);
      } else if (["approve-refund","reject-refund"].includes(action) && row.refund === "none" &&
          db.prepare("SELECT 1 FROM requests WHERE order_id=? AND kind='refund'").get(id)) {
        db.prepare("UPDATE fulfillment SET refund=? WHERE id=?")
          .run(action === "approve-refund" ? "approved" : "rejected",id);
      } else conflict();
      db.prepare("INSERT INTO decisions VALUES(?,?,?,?)").run(id,actor,action,now());
    });
  }

  const levels = db.prepare(`SELECT i.sku,i.on_hand,i.held,p.price
    FROM inventory i LEFT JOIN product_prices p ON p.sku=i.sku`);
  function inventoryRows() {
    const byId = new Map(levels.all().map(row => [row.sku,row]));
    const local = db.prepare("SELECT *, '📦' AS emoji FROM local_products ORDER BY id DESC").all();
    return [...catalog,...local].map(p => {
      const row = byId.get(p.id);
      return {...p,price:row?.price ?? p.price,onHand:row?.on_hand ?? 0,
        held:row?.held ?? 0,stock:row ? row.on_hand-row.held : 0};
    });
  }
  function products() {
    return inventoryRows().map(({onHand,held,...product})=>product);
  }
  function linkSession(id,session) {
    return transaction(db, () => {
      if (!db.prepare("UPDATE test_orders SET session=? WHERE id=? AND status='pending'").run(session.id,id).changes) return false;
      db.prepare("UPDATE delivery_bookings SET redirect=? WHERE order_id=?").run(session.url,id);
      return true;
    });
  }
  return { inventoryRows, write:work=>transaction(db,work), slots, linkSession, create, settle, recover, products, get, decide };
}
module.exports = inventory;
