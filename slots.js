const {createHash} = require("node:crypto");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code,status = 409) => { throw Object.assign(new Error(code),{code,status}); };

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace("Z",".000Z") ? ms : NaN;
}

function configuration() {
  try {
    const rows = JSON.parse(process.env.DELIVERY_WINDOWS || "null");
    if (!Array.isArray(rows) || !rows.length) return null;
    const ids = new Set();
    const areas = new Set();
    for (const {id,pins,start,end,cutoff,capacity} of rows) {
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id) ||
          !Array.isArray(pins) || !pins.length || !Number.isSafeInteger(capacity) || capacity < 0 ||
          !(instant(cutoff) <= instant(start) && instant(start) < instant(end))) return null;
      ids.add(id);
      for (const pin of pins) {
        const area = [pin,start,end].join("/");
        if (typeof pin !== "string" || !/^[1-9]\d{5}$/.test(pin) || areas.has(area)) return null;
        areas.add(area);
      }
    }
    return rows;
  } catch { return null; }
}

function migrate(db) {
  // Legacy orders have no slot. Never infer a booking from a requested ETA.
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_bookings (
    order_id TEXT PRIMARY KEY REFERENCES test_orders(id),
    window_id TEXT NOT NULL, starts TEXT NOT NULL, ends TEXT NOT NULL,
    attempt TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, redirect TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS window_bookings ON delivery_bookings(window_id);
  CREATE TABLE IF NOT EXISTS window_identity (
    id TEXT PRIMARY KEY, starts TEXT NOT NULL, ends TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS window_limits (
    window_id TEXT PRIMARY KEY, revision TEXT NOT NULL, capacity INTEGER NOT NULL CHECK(capacity>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS slot_config (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision TEXT NOT NULL
  ) STRICT;`);
}

function slots(db,now) {
  const rows = configuration();
  const revision = digest([rows,process.env.DELIVERY_PINCODES]);
  // An ID seen in a quote must never silently start referring to another time.
  const remember = db.prepare("INSERT OR IGNORE INTO window_identity VALUES(?,?,?)");
  for (const row of rows || []) remember.run(row.id,row.start,row.end);
  db.prepare("INSERT OR REPLACE INTO slot_config VALUES(1,?)").run(revision);
  const usage = db.prepare(`SELECT count(*) AS n FROM delivery_bookings b
    JOIN fulfillment f ON f.id=b.order_id WHERE b.window_id=? AND f.state IN ('held','deducted')`);
  const changed = db.prepare("SELECT 1 FROM window_identity WHERE id=? AND (starts<>? OR ends<>?)");
  const revisionQuery = db.prepare("SELECT revision FROM slot_config WHERE singleton=1");
  function configured() {
    if (!rows || revisionQuery.get()?.revision !== revision) fail("slots_unconfigured",503);
    return rows;
  }
  const override = db.prepare("SELECT capacity FROM window_limits WHERE window_id=? AND revision=?");
  function describe(row) {
    if (changed.get(row.id,row.start,row.end)) fail("slots_unconfigured",503);
    const capacity = override.get(row.id,revision)?.capacity ?? row.capacity;
    const booked = usage.get(row.id).n;
    return {...row,capacity,booked,remaining:Math.max(0,capacity-booked),closed:now()>=instant(row.cutoff)};
  }
  function remaining(row) {
    return describe(row).remaining;
  }
  function available(pin) {
    return configured().filter(w => w.pins.includes(pin) && now()<instant(w.cutoff))
      .map(w => ({id:w.id,start:w.start,end:w.end,remaining:remaining(w)}))
      .sort((a,b)=>a.start.localeCompare(b.start));
  }
  function select(pin,id) {
    const row = configured().find(w=>w.id===id && w.pins.includes(pin));
    if (!row || now()>=instant(row.cutoff) || !remaining(row)) fail("slot_unavailable");
    return {id,start:row.start,end:row.end,cutoff:row.cutoff};
  }

  const lookup = db.prepare(`SELECT b.fingerprint,b.redirect,o.id,o.status FROM delivery_bookings b
    JOIN test_orders o ON o.id=b.order_id WHERE b.attempt=?`);
  function attempt(req,owner) {
    const key = req.get("Idempotency-Key");
    if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))
      fail("invalid_attempt",400);
    const {items,customer,slotId,savedAddressId,paymentMethod,expectedTotal} = req.body;
    const fingerprint = digest([owner,req.path,slotId,savedAddressId,paymentMethod,expectedTotal,
      customer.name,customer.phone,customer.address,customer.pincode,
      Array.isArray(items) && items.map(line=>[line?.id,line?.qty])]);
    return {key:digest(key.toLowerCase()),fingerprint};
  }
  function replay({key,fingerprint}) {
    const row = lookup.get(key);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) fail("attempt_conflict");
    if (row.status === "test_cod") return {orderNumber:row.id,test:true};
    if (row.status === "simulating") return {id:row.id,simulated:true};
    if (row.status === "pending" && row.redirect) return {id:row.id,url:row.redirect};
    if (row.status === "pending") fail("checkout_pending");
    fail("attempt_closed");
  }
  function reserve(id,window,token) {
    db.prepare(`INSERT INTO delivery_bookings
      (order_id,window_id,starts,ends,attempt,fingerprint) VALUES(?,?,?,?,?,?)`)
      .run(id,window.id,window.start,window.end,token.key,token.fingerprint);
  }
  function setLimit(id,capacity) {
    db.prepare("INSERT OR REPLACE INTO window_limits VALUES(?,?,?)").run(id,revision,capacity);
  }
  return {available,select,attempt,replay,reserve,windows:()=>configured().map(describe),setLimit};
}
module.exports = {migrate,slots,configuration};
