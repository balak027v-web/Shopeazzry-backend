const { randomUUID } = require("node:crypto");

function validStreet(text) {
  return typeof text === "string" && text.length <= 300 && /\p{L}/u.test(text) &&
    !/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
}

function accounts(app, db, identify, coverage) {
  if (!db.postgres) db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS saved_addresses (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES customers(id),
      address TEXT NOT NULL, pincode TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_owner ON saved_addresses(owner);
  `);
  const create = db.prepare("INSERT INTO customers VALUES (?,?) ON CONFLICT(subject) DO NOTHING");
  const account = db.prepare("SELECT id FROM customers WHERE subject=?");
  const list = db.prepare("SELECT id,address,pincode FROM saved_addresses WHERE owner=? ORDER BY rowid");
  const read = db.prepare("SELECT id,address,pincode FROM saved_addresses WHERE owner=? AND id=?");
  const insert = db.prepare("INSERT INTO saved_addresses(id,owner,address,pincode) VALUES(?,?,?,?)");
  const edit = db.prepare("UPDATE saved_addresses SET address=?,pincode=? WHERE owner=? AND id=?");
  const remove = db.prepare("DELETE FROM saved_addresses WHERE owner=? AND id=?");

  async function resolveIdentity(req,res,next,allowGuest) {
    res.set("Cache-Control","private, no-store");
    let actor;
    try {
      actor = await identify(req);
    } catch {
      return res.status(503).json({error:"identity_unavailable"});
    }
    if (actor === null && allowGuest) return next();
    if (!actor || typeof actor.id !== "string" || !actor.id.trim() ||
        actor.id.length > 512 || /[\x00-\x1f\x7f]/.test(actor.id)) {
      return res.status(401).json({error:"authentication_required"});
    }
    if (actor.role !== "customer") return res.status(403).json({error:"customer_required"});
    try {
      if (!await account.get(actor.id)) await create.run(randomUUID(),actor.id);
      res.locals.owner = (await account.get(actor.id)).id;
      next();
    } catch (error) { next(error); }
  }

  const authenticate = (req,res,next) => resolveIdentity(req,res,next,false);
  const base = "/api/account/addresses";
  const missing = res => res.status(404).json({error:"address_unavailable"});
  app.use("/api/account",authenticate);
  app.get("/api/account",(req,res) => res.json({id:res.locals.owner}));
  app.get(base,async (req,res) => res.json({addresses:await list.all(res.locals.owner)}));
  app.get(base+"/:id",async (req,res) => {
    const row = await read.get(res.locals.owner,req.params.id);
    return row ? res.json(row) : missing(res);
  });

  async function write(req,res) {
    const owner = res.locals.owner;
    const id = req.params.id;
    if (id && !await read.get(owner,id)) return missing(res);
    const body = req.body;
    if (!body || !validStreet(body.address) ||
        Object.keys(body).some(k => !["address","pincode"].includes(k))) {
      return res.status(400).json({error:"invalid_address"});
    }
    const result = coverage(body.pincode);
    if (!result.serviceable) return res.status(result.error === "coverage_unconfigured" ? 503 : 400)
      .json({error:result.error || "unsupported_pin"});
    const address = body.address.trim();
    const key = id || randomUUID();
    if (id) {
      if (!(await edit.run(address,result.pincode,owner,key)).changes) return missing(res);
    } else await insert.run(key,owner,address,result.pincode);
    res.status(id ? 200 : 201).json({id:key,address,pincode:result.pincode});
  }
  app.post(base,write);
  app.put(base+"/:id",write);
  app.delete(base+"/:id",async (req,res) => {
    if (!(await remove.run(res.locals.owner,req.params.id)).changes) return missing(res);
    res.sendStatus(204);
  });

  // Guest checkout uses inline fields. Never fall back to them for a saved reference.
  function resolveAddress(req,res,next) {
    if (!Object.hasOwn(req.body || {}, "savedAddressId")) {
      if (req.path === "/api/quote") return next();
      return resolveIdentity(req,res,next,req.path === "/api/orders");
    }
    return authenticate(req,res,() => {
      const {savedAddressId,customer} = req.body;
      if (typeof savedAddressId !== "string" || !customer || typeof customer !== "object" ||
          Array.isArray(customer) || "address" in customer || "pincode" in customer) {
        return res.status(400).json({error:"invalid_address"});
      }
      const saved = read.get(res.locals.owner,savedAddressId);
      if (!saved) return missing(res);
      req.body.customer = {...customer,address:saved.address,pincode:saved.pincode};
      next();
    });
  }
  return {resolveAddress, authenticate};
}
module.exports = {accounts,validStreet};
