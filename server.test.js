const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const create = require("./server");
const basket = {
  items: [{ id: 1, qty: 1 }], expectedTotal: 47,
  customer: { name: "Test", phone: "9000000000", pincode: "560034", address: "Fixture" },
  paymentMethod: "cod"
};
const sessionPath = "/create-checkout-session";

function setup(t, mode, provider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-"));
  Object.assign(process.env, {
    HOLD_MINUTES:"30", CHECKOUT_MODE: mode, NODE_ENV: mode === "simulate" ? "development" : "production",
    ORDER_DB_PATH: path.join(dir,"fixture.sqlite"), DELIVERY_PINCODES: "560034",
    FRONTEND_SUCCESS_URL: "", FRONTEND_CANCEL_URL: "",
    STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "fixture"
  });
  t.after(() => fs.rmSync(dir, {recursive:true}));
  return (options = {}) => {
    const {app,db,stripe} = create({upiProvider:provider,...options});
    const server = app.listen(0, "127.0.0.1");
    let closed = false;
    function close() {
      if (!closed) { server.close(); db.close(); closed = true; }
    }
    t.after(close);
    const call = async (route, data, headers = {}) => {
      if (!server.listening) await require("node:events").once(server,"listening");
      return fetch(
      "http://127.0.0.1:" + server.address().port + "/api" + route,
      data ? {method:"POST", body:JSON.stringify(data), headers:{"content-type":"application/json",...headers}} : {headers}
      );
    };
    return {call,db,stripe,close};
  };
}

test("catalog, hosted origin, disabled checkout and production guards", async t => {
  const open = setup(t, "disabled");
  const {call} = open();
  const origin = "https://shopeazzy.com";
  const products = await call("/products?category=fruits&q=tomatoes", null, {origin});
  assert.equal(products.headers.get("access-control-allow-origin"), origin);
  assert.equal((await products.json()).products[0].id, 1);
  assert.ok((await (await call("/categories")).json()).categories.includes("fruits"));
  assert.equal((await call("/orders",basket)).status,503);
  assert.equal((await call("/orders")).status,404);
  process.env.CHECKOUT_MODE = "simulate";
  assert.throws(open,/Unsafe/);
  process.env.CHECKOUT_MODE = "stripe-test";
  process.env.STRIPE_SECRET_KEY = "invalid";
  assert.throws(open,/test keys/);
});

test("quote, address, scheduling, COD restart and private support records", async t => {
  const open = setup(t,"simulate");
  const {call,close} = open();
  for (const change of [
    {items:[{id:1,qty:151}]}, {items:[{id:1,qty:1.5}]}, {slot:"scheduled"},
    {customer:{...basket.customer,pincode:"123456"}}, {customer:{...basket.customer,phone:"abc"}}
  ]) assert.equal((await call("/quote",{...basket,...change})).status,400);
  const quote = await (await call("/quote",{...basket,items:[{id:1,qty:7}]})).json();
  assert.equal(quote.deliveryFee,0);
  assert.equal(quote.savings,56);
  assert.equal((await call("/orders",{...basket,expectedTotal:1})).status,409);
  const scheduledFor = new Date(Date.now()+3600000).toISOString();
  const {orderNumber} = await (await call("/orders",{...basket,slot:"scheduled",scheduledFor})).json();
  close();
  const restarted = open();
  const url = "/checkout/"+orderNumber;
  const status = await (await restarted.call(url)).json();
  assert.equal(status.eta,scheduledFor);
  assert.equal(status.status,"test_cod");
  assert.equal(status.customer,undefined);
  const saved = restarted.db.prepare("SELECT details FROM test_orders").get();
  assert.deepEqual(JSON.parse(saved.details).customer,basket.customer);
  for (const kind of ["support","return","refund"]) {
    assert.equal((await restarted.call(url+"/requests",{kind,message:"test"})).status,kind==="refund"?409:201);
  }
});

test("local simulator only, no electronic payment through COD endpoint", async t => {
  const {call} = setup(t,"simulate")();
  for (const paymentMethod of ["upi","card"]) {
    const data = {...basket,paymentMethod};
    assert.equal((await call("/orders",data)).status,400);
    const {id,simulated} = await (await call(sessionPath,data)).json();
    assert.equal(simulated,true);
    const status = paymentMethod === "upi" ? "failed" : "paid";
    await call("/simulate/"+id,{status});
    assert.equal((await (await call("/checkout/"+id)).json()).status,"simulated_"+status);
  }
});

test("signed Stripe events, mismatch, pending, replay and refund request", async t => {
  const {call,stripe} = setup(t,"stripe-test")();
  assert.equal((await call(sessionPath,{...basket,paymentMethod:"upi"})).status,503);
  let params;
  stripe.checkout.sessions.create = async p => {
    params = p;
    return {id:"cs_test_fixture",url:"https://checkout.stripe.com/test",livemode:false};
  };
  const {id} = await (await call(sessionPath,{...basket,paymentMethod:"card"})).json();
  assert.equal(params.line_items[0].price_data.unit_amount,4700);
  assert.match(params.success_url,/^https:\/\/shopeazzy\.com/);
  const url = "/checkout/"+id;
  const send = (change,invalid=false) => {
    const event = {livemode:false,type:"checkout.session.completed",data:{object:{
      client_reference_id:id, id:"cs_test_fixture", amount_total:4700,currency:"inr",
      livemode:false, mode:"payment", payment_status:"paid",...change
    }}};
    const sig = stripe.webhooks.generateTestHeaderString({payload:JSON.stringify(event),secret:"fixture"});
    return call("/stripe/webhook",event,{"stripe-signature":invalid?"bad":sig});
  };
  assert.equal((await send({},true)).status,400);
  for (const change of [{amount_total:1},{currency:"usd"},{id:"other"},{livemode:true}])
    assert.equal((await send(change)).status,400);
  await send({payment_status:"unpaid"});
  assert.equal((await (await call(url)).json()).status,"pending");
  for (let i=0;i<2;i++) assert.equal((await send({})).status,204);
  assert.equal((await (await call(url)).json()).status,"paid");
  assert.equal((await call(url+"/requests",{kind:"refund",message:"fixture"})).status,201);
});

test("UPI sandbox contract with fake transport and fake verifier only", async t => {
  const provider = {
    environment:"sandbox", checkoutOrigin:"https://upi.invalid",
    create:async data => {
      assert.equal(data.amount,4700);
      return {environment:"sandbox",id:"fixture",url:"https://upi.invalid/test"};
    },
    verifyAndDecode:async (raw,headers) => {
      if (!headers["fixture"]) throw new Error();
      return JSON.parse(raw);
    }
  };
  const {call,db} = setup(t,"upi-test",provider)();
  const {id} = await (await call(sessionPath,{...basket,paymentMethod:"upi"})).json();
  const event = {reference:id,session:"fixture",amount:4700,currency:"INR",
    environment:"sandbox",method:"upi",status:"captured"};
  assert.equal((await call("/upi/webhook",event)).status,400);
  assert.equal((await call("/upi/webhook",{...event,amount:1},{fixture:"yes"})).status,400);
  assert.equal((await call("/upi/webhook",event,{fixture:"yes"})).status,204);
  assert.equal((await call("/upi/webhook",event,{fixture:"yes"})).status,204);
  assert.deepEqual(counts(db),[149,0]);
  assert.equal((await (await call("/checkout/"+id)).json()).status,"paid");
});

test("COD-only hosting rejects both online methods and has no simulation endpoint", async t => {
  const {call} = setup(t, "cod-test")();
  for (const paymentMethod of ["upi","card"]) {
    assert.equal((await call(sessionPath,{...basket,paymentMethod})).status,503);
  }
  assert.equal((await call("/simulate/fixture",{status:"paid"})).status,404);
  assert.equal((await call("/orders",basket)).status,201);
});

function counts(db) {
  const {on_hand,held} = db.prepare("SELECT * FROM inventory WHERE sku=1").get();
  return [on_hand,held];
}
const online = {...basket,paymentMethod:"card"};

test("two separate Node processes race for the last unit on one SQLite file", async t => {
  const {db} = setup(t,"cod-test")();
  db.exec("UPDATE inventory SET on_hand=1 WHERE sku=1");
  const {spawn} = require("node:child_process");
  const {once} = require("node:events");
  const urls = await Promise.all([1,2].map(async () => {
    const child = spawn(process.execPath, ["-e", `
      const {app} = require('./server')();
      const server = app.listen(0,'127.0.0.1',()=>process.send(server.address().port));
    `], {stdio:["ignore","ignore","inherit","ipc"]});
    t.after(async () => {
      if (child.exitCode === null) {
        const done = once(child,"exit");
        child.kill();
        await done;
      }
    });
    const [port] = await once(child,"message",{signal:AbortSignal.timeout(5000)});
    return "http://127.0.0.1:"+port+"/api/orders";
  }));
  const responses = await Promise.all(urls.map(url => fetch(url,{
    method:"POST",body:JSON.stringify(basket),headers:{"content-type":"application/json"}
  })));
  const statuses = responses.map(r=>r.status).sort();
  assert.equal(statuses[0],201);
  assert.ok([400,409].includes(statuses[1]));
  assert.deepEqual(counts(db),[0,0]);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,1);
});

test("forced failure on second SKU rolls back the entire reservation", async t => {
  const {call,db} = setup(t,"simulate")();
  db.exec(`CREATE TRIGGER inject_failure BEFORE UPDATE ON inventory WHEN NEW.sku=2
           BEGIN SELECT RAISE(ABORT,'test fault'); END`);
  const items = [...basket.items,{id:2,qty:1}];
  const {grandTotal} = await (await call("/quote",{...basket,items})).json();
  assert.equal((await call(sessionPath,{...online,items,expectedTotal:grandTotal})).status,500);
  assert.deepEqual(counts(db),[150,0]);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,0);
});

test("active holds survive restart, expire once, and ignore late success", async t => {
  let time = Date.now();
  const open = setup(t,"simulate");
  const start = () => open({now:()=>time});
  const first = start();
  const {id} = await (await first.call(sessionPath,online)).json();
  assert.deepEqual(counts(first.db),[150,1]);
  first.close();
  time += 60000;
  const second = start();
  assert.deepEqual(counts(second.db),[150,1]);
  assert.equal((await (await second.call("/products/1")).json()).stock,149);
  second.close();
  time += 1800000;
  const third = start();
  assert.deepEqual(counts(third.db),[150,0]);
  await third.call("/simulate/"+id,{status:"paid"});
  assert.equal((await (await third.call("/checkout/"+id)).json()).status,"expired");
  assert.deepEqual(counts(third.db),[150,0]);
});

test("session failure releases, signed failures and success replays settle only once", async t => {
  const {call,db,stripe} = setup(t,"stripe-test")();
  stripe.checkout.sessions.create = async () => {throw new Error("fixture");};
  assert.equal((await call(sessionPath,online)).status,500);
  assert.deepEqual(counts(db),[150,0]);
  stripe.checkout.sessions.create = async p => ({
    id:p.client_reference_id,url:"https://checkout.stripe.com/test",livemode:false
  });
  for (const success of [false,true]) {
    const {id} = await (await call(sessionPath,online)).json();
    assert.deepEqual(counts(db),[150,1]);
    const send = paid => {
      const body = {livemode:false,type:paid?"checkout.session.completed":"checkout.session.async_payment_failed",
        data:{object:{client_reference_id:id,id,livemode:false,currency:"inr",amount_total:4700,
          mode:"payment",payment_status:paid?"paid":"unpaid"}}};
      const sig = stripe.webhooks.generateTestHeaderString({payload:JSON.stringify(body),secret:"fixture"});
      return call("/stripe/webhook",body,{"stripe-signature":sig});
    };
    const results = await Promise.all([send(success),send(success)]);
    assert.ok(results.every(r=>r.status===204));
    await send(!success);
    assert.deepEqual(counts(db),[success?149:150,0]);
  }
});

test("operations deny by default, enforce roles, audit and prevent double restock", async t => {
  const open = setup(t,"simulate");
  const first = open();
  const {orderNumber} = await (await first.call("/orders",basket)).json();
  const cancel = "/operations/"+orderNumber+"/cancel-cod";
  assert.equal((await first.call(cancel,{role:"dispatch"})).status,401);
  first.close();
  let role = "refund";
  const {call,db} = open({identify:()=>({id:"fixture",role})});
  assert.equal((await call(cancel,{})).status,403);
  role = "dispatch";
  assert.equal((await call(cancel,{})).status,204);
  assert.equal((await call(cancel,{})).status,409);
  assert.deepEqual(counts(db),[150,0]);
  const {id} = await (await call(sessionPath,online)).json();
  const ops = "/operations/"+id+"/";
  assert.equal((await call(ops+"dispatch",{})).status,409);
  await call("/simulate/"+id,{status:"paid"});
  assert.equal((await call(ops+"deliver",{})).status,409);
  for (const action of ["dispatch","deliver"]) assert.equal((await call(ops+action,{})).status,204);
  role = "refund";
  assert.equal((await call(ops+"approve-refund",{})).status,409);
  await call("/checkout/"+id+"/requests",{kind:"refund",message:"fixture"});
  assert.equal((await call(ops+"approve-refund",{})).status,204);
  assert.equal((await call(ops+"approve-refund",{})).status,409);
  assert.equal(db.prepare("SELECT count(*) n FROM decisions").get().n,4);
  assert.deepEqual(counts(db),[149,0]);
});
