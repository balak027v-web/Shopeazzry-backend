const path = require("node:path");

module.exports = function admin(app, db, stock, identify, now) {
  // Same-origin only. The adapter is responsible for authenticating the session.
  app.use("/admin", async (req,res,next) => {
    res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
    const origin = req.get("Origin");
    if ((origin && origin !== req.protocol + "://" + req.get("host")) ||
        (req.get("Sec-Fetch-Site") && !["same-origin","none"].includes(req.get("Sec-Fetch-Site"))))
      return res.sendStatus(403);
    let actor;
    try { actor = await identify(req); }
    catch { return res.sendStatus(503); }
    if (typeof actor?.id !== "string" || !actor.id.trim() || actor.id.length > 512) return res.sendStatus(401);
    if (actor.role !== "admin") return res.sendStatus(403);
    res.locals.actor = actor.id;
    next();
  });
  for (const file of ["index.html","dashboard.js","dashboard.css"]) {
    app.get(file==="index.html"?"/admin/":"/admin/"+file,(req,res)=>res.sendFile(path.join(__dirname,"admin",file)));
  }

  const latest = db.prepare("SELECT coalesce(max(seq),0) version FROM admin_changes");
  const log = db.prepare("SELECT * FROM admin_changes ORDER BY seq DESC LIMIT 50");
  const orders = db.prepare(`SELECT o.id,o.method,o.status,o.amount,f.dispatch,f.refund
    FROM test_orders o LEFT JOIN fulfillment f ON f.id=o.id ORDER BY o.rowid DESC LIMIT 50`);
  function windows() {
    try { return stock.slots.windows(); }
    catch (err) { if (err.code === "slots_unconfigured") return null; throw err; }
  }
  app.get("/admin/state",(req,res)=>{
    res.json(stock.write(()=>({version:latest.get().version,products:stock.inventoryRows(),
      orders:orders.all(),changes:log.all(),windows:windows()})));
  });

  app.post("/admin/products",(req,res)=>{
    if (!req.is("application/json") || req.get("X-ShopEazzy-Admin")!=="change") return res.sendStatus(403);
    const {name,unit,cat,price,mrp,onHand,version}=req.body||{};
    const valid=(s,max)=>typeof s==="string" && s===s.trim() && s.length<=max &&
      /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .%()+,/-]*$/u.test(s);
    if (!valid(name,80) || !valid(unit,24) ||
        !["fruits","dairy","snacks","beverages","household","personal"].includes(cat) ||
        ![price,mrp,onHand].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=1000000) ||
        !price || price>mrp || !Number.isSafeInteger(version)) return res.sendStatus(400);
    const id=stock.write(()=>{
      if (latest.get().version!==version || stock.inventoryRows().some(p=>
        p.name.toLowerCase()===name.toLowerCase() && p.unit.toLowerCase()===unit.toLowerCase())) return null;
      const sku=db.prepare("SELECT max(9999,coalesce(max(sku),0))+1 id FROM inventory").get().id;
      db.prepare("INSERT INTO inventory(sku,on_hand) VALUES(?,?)").run(sku,onHand);
      db.prepare("INSERT INTO local_products VALUES(?,?,?,?,?,?)").run(sku,name,unit,cat,price,mrp);
      db.prepare("INSERT INTO admin_changes(actor,kind,target,previous,value,reason,time) VALUES(?,?,?,?,?,?,?)")
        .run(res.locals.actor,"product",String(sku),0,onHand,"Opening stock",now());
      return sku;
    });
    if (!id) return res.sendStatus(409);
    res.status(201).json({id});
  });

  app.post("/admin/change",(req,res)=>{
    if (!req.is("application/json") || req.get("X-ShopEazzy-Admin") !== "change") return res.sendStatus(403);
    const {kind,target,value,previous,reason,version} = req.body || {};
    if (!["stock","price","capacity"].includes(kind) || typeof target !== "string" ||
        !Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(previous) ||
        !Number.isSafeInteger(version) || value===previous ||
        typeof reason !== "string" || !reason.trim() || reason.length > 120) return res.sendStatus(400);

    const result = stock.write(()=>{
      if (latest.get().version !== version) return 409;
      if (kind === "capacity") {
        const window = windows()?.find(w=>w.id===target);
        if (!window || window.closed || previous !== window.capacity || value < window.booked) return 409;
        stock.slots.setLimit(target,value);
      } else {
        const product = stock.inventoryRows().find(p=>String(p.id)===target);
        if (!product) return 404;
        if (kind === "stock") {
          if (previous !== product.onHand || value < product.held) return 409;
          db.prepare("UPDATE inventory SET on_hand=? WHERE sku=?").run(value,product.id);
        } else {
          if (!value || value > product.mrp) return 400;
          if (previous !== product.price) return 409;
          db.prepare("INSERT OR REPLACE INTO product_prices VALUES(?,?)").run(product.id,value);
        }
      }
      db.prepare(`INSERT INTO admin_changes(actor,kind,target,previous,value,reason,time)
        VALUES(?,?,?,?,?,?,?)`).run(res.locals.actor,kind,target,previous,value,reason.trim(),now());
      return 204;
    });
    res.sendStatus(result);
  });
};
