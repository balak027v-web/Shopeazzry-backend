// Ownership is assigned once inside the inventory transaction. No backfill by
// email, address, phone number or reference is permitted.
module.exports = function history(app, db, authenticate) {
  const base = "/api/account/orders";
  const select = `SELECT o.id,o.method,o.status,o.details,
    f.dispatch,f.refund,c.settled_at
    FROM customer_orders c JOIN test_orders o ON o.id=c.order_id
    LEFT JOIN fulfillment f ON f.id=o.id WHERE c.owner=?`;
  const list = db.prepare(select + " ORDER BY o.rowid DESC");
  const find = db.prepare(select + " AND o.id=?");
  const decisions = db.prepare(`SELECT action,time FROM decisions d JOIN customer_orders c
    ON c.order_id=d.order_id WHERE c.owner=? AND d.order_id=? ORDER BY d.rowid`);

  function summary(row) {
    const {createdAt,grandTotal,slot,eta,window} = JSON.parse(row.details);
    return {
      id:row.id, test:true, createdAt, grandTotal, method:row.method,
      window:window ? {start:window.start,end:window.end} : null,
      requestedFor:slot === "scheduled" ? eta : null,
      status:row.status, payment:row.method === "cod" ? null : row.status,
      delivery:row.dispatch, refund:row.refund, settledAt:row.settled_at
    };
  }

  async function owned(req,res,next) {
    const row = await find.get(res.locals.owner,req.params.id);
    if (!row) return res.status(404).json({error:"order_unavailable"});
    res.locals.order = row;
    next();
  }

  // /api/account already runs the customer authentication middleware.
  app.get(base,async (req,res) => res.json({orders:(await list.all(res.locals.owner)).map(summary)}));
  app.get(base+"/:id",owned,async (req,res) => {
    const row = res.locals.order;
    const {lines,itemTotal,deliveryFee} = JSON.parse(row.details);
    res.json({...summary(row),itemTotal,deliveryFee,
      items:lines.map(({id,name,unit,price,qty}) => ({id,name,unit,price,qty})),
      decisions:await decisions.all(res.locals.owner,row.id)});
  });
  function status(req,res) {
    res.json(summary(res.locals.order));
  }
  app.get(base+"/:id/status",owned,status);
  app.get("/api/checkout/:id",authenticate,owned,status);
  return owned;
};
