const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const create = require("./server");
const {randomUUID} = require("node:crypto");
const fixtureWindow = {id:"sample",pins:["560034"],capacity:20,
  cutoff:"2099-02-01T08:00:00Z",start:"2099-02-01T09:00:00Z",end:"2099-02-01T11:00:00Z"};
const basket = {
  slotId:"sample",
  items: [{ id: 1, qty: 1 }], expectedTotal: 47,
  customer: { name: "Test", phone: "9000000000", pincode: "560034", address: "Fixture" },
  paymentMethod: "cod"
};
const signedIn = {identify:()=>({role:"customer",id:"order-fixture"})};
const sessionPath = "/create-checkout-session";

function setup(t, mode, provider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-"));
  Object.assign(process.env, {
    DELIVERY_WINDOWS:JSON.stringify([fixtureWindow]), HOLD_MINUTES:"30", CHECKOUT_MODE: mode, NODE_ENV: mode === "simulate" ? "development" : "production",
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
    const call = async (route, data, headers = {}, method = data ? "POST" : "GET") => {
      if (!server.listening) await require("node:events").once(server,"listening");
      return fetch(
      "http://127.0.0.1:" + server.address().port + (route.startsWith("/admin/") ? route : "/api" + route),
      {method,body:data ? JSON.stringify(data) : undefined,headers:{"content-type":"application/json","Idempotency-Key":randomUUID(),...headers}}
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
  const {call,close} = open(signedIn);
  for (const change of [
    {items:[{id:1,qty:151}]}, {items:[{id:1,qty:1.5}]}, {slot:"scheduled"},
    {customer:{...basket.customer,pincode:"123456"}}, {customer:{...basket.customer,phone:"abc"}}
  ]) assert.equal((await call("/quote",{...basket,...change})).status,400);
  const quote = await (await call("/quote",{...basket,items:[{id:1,qty:7}]})).json();
  assert.equal(quote.deliveryFee,0);
  assert.equal(quote.savings,56);
  assert.equal((await call("/orders",{...basket,expectedTotal:1})).status,409);
  const {orderNumber} = await (await call("/orders",basket)).json();
  close();
  const restarted = open(signedIn);
  const url = "/checkout/"+orderNumber;
  const status = await (await restarted.call(url)).json();
  assert.equal(status.window.start,fixtureWindow.start);
  assert.equal(status.status,"test_cod");
  assert.equal(status.customer,undefined);
  const saved = restarted.db.prepare("SELECT details FROM test_orders").get();
  assert.deepEqual(JSON.parse(saved.details).customer,basket.customer);
  for (const kind of ["support","return","refund"]) {
    assert.equal((await restarted.call(url+"/requests",{kind,message:"test"})).status,kind==="refund"?409:201);
  }
});

test("local simulator only, no electronic payment through COD endpoint", async t => {
  const {call} = setup(t,"simulate")(signedIn);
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
  const {call,stripe} = setup(t,"stripe-test")(signedIn);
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
  const {call,db} = setup(t,"upi-test",provider)(signedIn);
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
  const {call} = setup(t, "cod-test")(signedIn);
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
  const urls = await checkoutServers(t);
  const responses = await Promise.all(urls.map(url => fetch(url,{
    method:"POST",body:JSON.stringify(basket),headers:{"content-type":"application/json","Idempotency-Key":randomUUID()}
  })));
  const statuses = responses.map(r=>r.status).sort();
  assert.equal(statuses[0],201);
  assert.ok([400,409].includes(statuses[1]));
  assert.deepEqual(counts(db),[0,0]);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,1);
});

test("forced failure on second SKU rolls back the entire reservation", async t => {
  const {call,db} = setup(t,"simulate")(signedIn);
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
  const start = () => open({...signedIn,now:()=>time});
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
  const {call,db,stripe} = setup(t,"stripe-test")(signedIn);
  stripe.checkout.sessions.create = async () => {throw new Error("fixture");};
  assert.equal((await call(sessionPath,online)).status,500);
  assert.deepEqual(counts(db),[150,0]);
  assert.equal(await remaining(call),20);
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
    assert.equal(await remaining(call),success?19:20);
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
  role = "customer";
  const {id} = await (await call(sessionPath,online)).json();
  role = "dispatch";
  const ops = "/operations/"+id+"/";
  assert.equal((await call(ops+"dispatch",{})).status,409);
  role = "customer";
  await call("/simulate/"+id,{status:"paid"});
  role = "dispatch";
  assert.equal((await call(ops+"deliver",{})).status,409);
  for (const action of ["dispatch","deliver"]) assert.equal((await call(ops+action,{})).status,204);
  role = "refund";
  assert.equal((await call(ops+"approve-refund",{})).status,409);
  role = "customer";
  await call("/checkout/"+id+"/requests",{kind:"refund",message:"fixture"});
  role = "refund";
  assert.equal((await call(ops+"approve-refund",{})).status,204);
  assert.equal((await call(ops+"approve-refund",{})).status,409);
  assert.equal(db.prepare("SELECT count(*) n FROM decisions").get().n,4);
  assert.deepEqual(counts(db),[149,0]);
});

test("PIN coverage validates input and distinguishes unsupported from unavailable", async t => {
  const {call} = setup(t,"disabled")();
  process.env.DELIVERY_PINCODES = "560034, 110001";
  for (const pincode of ["", "012345", "12345", "1234567", "12345a", 560034, ["560034"]]) {
    const r = await call("/serviceability",{pincode});
    assert.equal(r.status,400);
    assert.equal((await r.json()).error,"invalid_pin");
  }
  for (const pincode of ["560034","110001","123456"]) {
    const r = await call("/serviceability",{pincode:" "+pincode+" "});
    assert.equal(r.headers.get("cache-control"),"no-store");
    assert.deepEqual(await r.json(),{pincode,serviceable:pincode!=="123456"});
  }
});

test("checkout rejects missing or broken coverage configuration before stock changes", async t => {
  const {call,db} = setup(t,"simulate")(signedIn);
  for (const config of ["", "  ", "560034,bad", undefined]) {
    if (config === undefined) delete process.env.DELIVERY_PINCODES;
    else process.env.DELIVERY_PINCODES = config;
    for (const [url,body] of [["/serviceability",{pincode:"560034"}],["/quote",basket],
        ["/orders",basket],[sessionPath,online]]) {
      const r = await call(url,body);
      assert.equal(r.status,503);
      assert.equal((await r.json()).error,"coverage_unconfigured");
    }
  }
  assert.deepEqual(counts(db),[150,0]);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,0);
});

test("recheck coverage on quote and both submission routes despite an earlier positive result", async t => {
  const {call,db} = setup(t,"simulate")(signedIn);
  assert.equal((await (await call("/serviceability",{pincode:"560034"})).json()).serviceable,true);
  const quote = await (await call("/quote",basket)).json();
  assert.equal(quote.window.start,fixtureWindow.start);
  for (const address of [" ", "123", "x".repeat(301)]) {
    assert.equal((await call("/orders",{...basket,customer:{...basket.customer,address}})).status,400);
  }
  process.env.DELIVERY_PINCODES = "110001";
  for (const url of ["/quote","/orders",sessionPath]) {
    for (const pincode of ["560034","000000"]) {
      const r = await call(url,{...(url===sessionPath?online:basket),customer:{...basket.customer,pincode},serviceable:true});
      assert.equal(r.status,400);
      assert.equal((await r.json()).error,pincode==="560034"?"unsupported_pin":"invalid_pin");
    }
  }
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,0);
  assert.deepEqual(counts(db),[150,0]);
});

const book = "/account/addresses";
const place = {address:"Fixture Lane",pincode:"560034"};
const customer = id => ({id,role:"customer"});
function saved(id, payload=basket) {
  return {...payload,savedAddressId:id,customer:{name:"Fixture",phone:"9000000000"}};
}

test("no client identity or operator role can authorize a customer address", async t => {
  const open = setup(t,"simulate");
  const {call,db} = open();
  const fake = {"x-user-id":"fixture","x-role":"customer"};
  for (const [path,method,data] of [
    ["/account","GET"],[book,"GET"],[book,"POST",place],[book+"/a","GET"],
    [book+"/a","PUT",place],[book+"/a","DELETE"],["/quote","POST",saved("a")],
    ["/orders","POST",saved("a")],[sessionPath,"POST",saved("a",online)]
  ]) assert.equal((await call(path,data,fake,method)).status,401);
  assert.equal(db.prepare("SELECT count(*) n FROM customers").get().n,0);
  const denied = open({identify:()=>({role:"dispatch",id:"fixture"})});
  assert.equal((await denied.call(book)).status,403);
  const failed = open({identify:async()=>{throw new Error("not available");}});
  assert.equal((await failed.call(book)).status,503);
});

test("saved address ownership isolates reads, writes, deletion, quotes and both order paths", async t => {
  let user = customer("owner-A");
  const {call,db} = setup(t,"simulate")({identify:async()=>user});
  const a = await (await call("/account")).json();
  const result = await call(book,place);
  assert.equal(result.status,201);
  assert.match(result.headers.get("cache-control"),/no-store/);
  const {id} = await result.json();
  user = customer("owner-B");
  assert.notEqual((await (await call("/account")).json()).id,a.id);
  assert.deepEqual((await (await call(book+"?owner="+a.id)).json()).addresses,[]);
  for (const [path,data,method] of [
    [book+"/"+id,undefined,"GET"],[book+"/"+id,place,"PUT"],[book+"/"+id,undefined,"DELETE"],
    ["/quote",saved(id),"POST"],["/orders",saved(id),"POST"],[sessionPath,saved(id,online),"POST"]
  ]) {
    const response = await call(path,data,{},method);
    assert.equal(response.status,404);
    assert.deepEqual(await response.json(),{error:"address_unavailable"});
  }
  assert.deepEqual(counts(db),[150,0]);
  user = customer("owner-A");
  assert.deepEqual(await (await call(book+"/"+id)).json(),{...place,id});
});

test("address validation, edit, restart, coverage recheck, order snapshot and deletion", async t => {
  const open = setup(t,"simulate");
  const identity = {identify:()=>customer("fixture")};
  const first = open(identity);
  const profile = await (await first.call("/account")).json();
  for (const invalid of [{owner:"someone"},{address:"  "},{address:[]},{address:"A".repeat(301)},
    {address:"a\u0000b"},{pincode:"012345"},{pincode:"110001"},{pincode:560034}])
    assert.equal((await first.call(book,{...place,...invalid})).status,400);
  const {id} = await (await first.call(book,place)).json();
  const path = book+"/"+id;
  assert.equal((await first.call(path,{...place,owner:"other"},{},"PUT")).status,400);
  const edited = {...place,address:"Updated fixture street"};
  assert.equal((await first.call(path,edited,{},"PUT")).status,200);
  first.close();
  const {call,db} = open(identity);
  assert.deepEqual(await (await call("/account")).json(),profile);
  assert.deepEqual((await (await call(book)).json()).addresses,[{...edited,id}]);
  assert.equal((await call("/quote",{...basket,savedAddressId:id})).status,400);
  assert.equal((await call("/quote",saved(id))).status,200);
  process.env.DELIVERY_PINCODES = "";
  assert.equal((await call(book,place)).status,503);
  assert.equal((await call("/orders",saved(id))).status,503);
  process.env.DELIVERY_PINCODES = "560034";
  assert.equal((await call("/orders",saved(id))).status,201);
  assert.equal((await call(path,undefined,{},"DELETE")).status,204);
  assert.equal((await call("/quote",saved(id))).status,404);
  assert.deepEqual((await (await call(book)).json()).addresses,[]);
  assert.equal(JSON.parse(db.prepare("SELECT details FROM test_orders").get().details).customer.address,edited.address);
});

const historyPath = "/account/orders";
test("guest and legacy orders stay unowned, references and forged identities grant no access", async t => {
  const open = setup(t,"simulate");
  const guest = open();
  const guestId = (await (await guest.call("/orders",basket)).json()).orderNumber;
  assert.ok(guestId);
  assert.equal((await guest.call(sessionPath,online)).status,401);
  const forged = {"x-user-id":"fixture","x-role":"customer"};
  for (const path of [historyPath,historyPath+"/"+guestId,historyPath+"/"+guestId+"/status","/checkout/"+guestId])
    assert.equal((await guest.call(path,undefined,forged)).status,401);
  assert.equal((await guest.call("/checkout/"+guestId+"/requests",{kind:"support",message:"fixture"})).status,401);
  guest.close();
  const {call,db} = open(signedIn);
  assert.deepEqual(await (await call(historyPath)).json(),{orders:[]});
  for (const path of [historyPath+"/"+guestId,historyPath+"/"+guestId+"/status","/checkout/"+guestId])
    assert.equal((await call(path)).status,404);
  for (const fields of [{owner:"fixture"},{customerId:"fixture"},{orderId:guestId},
    {customer:{...basket.customer,ownerId:"fixture"}}])
    assert.equal((await call("/orders",{...basket,...fields})).status,400);
  assert.equal(db.prepare("SELECT count(*) n FROM customer_orders").get().n,0);
  const broken = open({identify:()=>{throw new Error("offline");}});
  assert.equal((await broken.call(historyPath)).status,503);
  assert.equal((await broken.call("/orders",basket)).status,503);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,1);
});

test("customer A's saved and inline orders cannot be listed, read, settled or modified by B", async t => {
  let actor = customer("customer-A");
  const {call,db} = setup(t,"simulate")({identify:()=>actor});
  const {id:owner} = await (await call("/account")).json();
  const {id:address} = await (await call(book,place)).json();
  const {orderNumber} = await (await call("/orders",saved(address))).json();
  const {id} = await (await call(sessionPath,online)).json();
  const history = await call(historyPath);
  assert.match(history.headers.get("cache-control"),/no-store/);
  assert.deepEqual((await history.json()).orders.map(o=>o.id),[id,orderNumber]);
  actor = customer("customer-B");
  const ownId = (await (await call("/orders",basket)).json()).orderNumber;
  const rows = await (await call(historyPath+"?owner="+owner)).json();
  assert.deepEqual(rows.orders.map(o=>o.id),[ownId]);
  for (const key of [id,orderNumber,"forged-reference"]) {
    for (const path of [historyPath+"/"+key,historyPath+"/"+key+"/status","/checkout/"+key]){
      const response = await call(path,undefined,{"x-owner":owner});
      assert.equal(response.status,404);
      assert.deepEqual(await response.json(),{error:"order_unavailable"});
    }
    assert.equal((await call("/checkout/"+key+"/requests",{kind:"support",message:"fixture"})).status,404);
    assert.equal((await call("/simulate/"+key,{status:"paid"})).status,404);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM requests").get().n,0);
  actor = null;
  assert.equal((await call("/checkout/"+id)).status,401);
  actor = {role:"dispatch",id:"customer-A"};
  assert.equal((await call(historyPath)).status,403);
  actor = customer("customer-A");
  assert.equal((await (await call("/checkout/"+id)).json()).payment,"simulating");
});

test("history preserves payment and fulfillment separately, exact timestamps and redacted snapshots across restart", async t => {
  let clock = Date.UTC(2026,0,1);
  let actor = customer("fixture");
  const options = {identify:()=>actor,now:()=>clock};
  const open = setup(t,"simulate");
  const first = open(options);
  const call = first.call;
  const {id} = await (await call(sessionPath,online)).json();
  const path = historyPath+"/"+id;
  const pending = await (await call(path)).json();
  assert.equal(pending.createdAt,new Date(clock).toISOString());
  assert.equal(pending.settledAt,null);
  assert.equal(pending.delivery,"blocked");
  assert.deepEqual(pending.decisions,[]);
  clock += 1000;
  await call("/simulate/"+id,{status:"paid"});
  const paidAt = clock;
  clock += 1000;
  await call("/simulate/"+id,{status:"failed"});
  const ready = await (await call(path+"/status")).json();
  assert.equal(ready.settledAt,paidAt);
  assert.equal(ready.payment,"simulated_paid");
  assert.equal(ready.delivery,"ready");
  actor = {role:"dispatch",id:"private-operator"};
  const actions = [];
  for (const action of ["dispatch","deliver"]) {
    clock += 1000;
    assert.equal((await call("/operations/"+id+"/"+action,{})).status,204);
    actions.push({action,time:clock});
  }
  first.close();
  actor = customer("fixture");
  const after = open(options);
  const detail = await (await after.call(path)).json();
  assert.deepEqual(detail.decisions,actions);
  assert.equal(detail.payment,"simulated_paid");
  assert.equal(detail.delivery,"test_delivered");
  assert.equal(detail.grandTotal,47);
  assert.equal(detail.items[0].qty,1);
  assert.equal(detail.items[0].id,1);
  assert.doesNotMatch(JSON.stringify(detail),/private-operator|9000000000|Fixture Lane|560034|customer|session|owner|"eta"/);
  const failed = (await (await after.call(sessionPath,online)).json()).id;
  await after.call("/simulate/"+failed,{status:"failed"});
  const failure = await (await after.call(historyPath+"/"+failed)).json();
  assert.equal(failure.payment,"simulated_failed");
  assert.equal(failure.delivery,"blocked");
  const cod = (await (await after.call("/orders",basket)).json()).orderNumber;
  const summary = await (await after.call(historyPath+"/"+cod)).json();
  assert.equal(summary.payment,null);
  assert.equal(summary.settledAt,null);
  assert.equal(summary.status,"test_cod");
});

test("upgrading a pre-history database never links an existing matching address or guest reference", async t => {
  const open = setup(t,"simulate");
  const {DatabaseSync} = require("node:sqlite");
  const old = new DatabaseSync(process.env.ORDER_DB_PATH);
  old.exec(`CREATE TABLE test_orders (
    id TEXT PRIMARY KEY, method TEXT NOT NULL, amount INTEGER NOT NULL,
    details TEXT NOT NULL, session TEXT UNIQUE, status TEXT NOT NULL
  )`);
  const oldId = "00000000-0000-4000-8000-000000000001";
  old.prepare("INSERT INTO test_orders VALUES(?, 'cod',4700,?,NULL,'test_cod')")
    .run(oldId,JSON.stringify({...basket,customer:{...basket.customer,address:place.address}}));
  old.close();
  const {call,db} = open(signedIn);
  const {id} = await (await call(book,place)).json();
  const {orderNumber} = await (await call("/orders",saved(id))).json();
  assert.deepEqual((await (await call(historyPath)).json()).orders.map(o=>o.id),[orderNumber]);
  assert.equal((await call("/checkout/"+oldId)).status,404);
  assert.equal(db.prepare("SELECT count(*) n FROM test_orders").get().n,2);
});

async function checkoutServers(t) {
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
  return urls;
}

const slotPath = "/delivery-slots";
const configured = (...windows) => {process.env.DELIVERY_WINDOWS = JSON.stringify(windows);};
const attemptKey = () => ({"Idempotency-Key":randomUUID()});
async function remaining(call, pincode="560034") {
  const result = await call(slotPath,{pincode});
  assert.equal(result.status,200);
  return (await result.json()).slots[0]?.remaining;
}

test("missing or invalid window configuration blocks checkout but not browsing",async t=>{
  const open = setup(t,"simulate");
  for (const config of ["","{","[]",JSON.stringify([fixtureWindow,fixtureWindow]),
    ...[{capacity:-1},{capacity:0.5},{pins:[]},{start:"2099-02-30T09:00:00Z"},
        {cutoff:fixtureWindow.end}].map(change=>JSON.stringify([{...fixtureWindow,...change}]))]) {
    process.env.DELIVERY_WINDOWS = config;
    const {call,db,close} = open(signedIn);
    assert.equal((await call("/products")).status,200);
    for (const [url,data] of [[slotPath,{pincode:"560034"}],["/quote",basket],["/orders",basket],[sessionPath,online]])
      assert.equal((await call(url,data)).status,503);
    assert.deepEqual(counts(db),[150,0]);
    close();
  }
});

test("PIN changes and forged windows rejected at quote and checkout, shared PINs use one pool",async t=>{
  const open = setup(t,"simulate");
  process.env.DELIVERY_PINCODES = "560034,110001,400001";
  configured({...fixtureWindow,pins:["560034","110001"],capacity:1});
  const {call,db} = open(signedIn);
  assert.equal((await call(slotPath,{pincode:"123456"})).status,400);
  assert.equal(await remaining(call,"400001"),undefined);
  const address = (await (await call(book,place)).json()).id;
  assert.equal((await call("/quote",saved(address))).status,200);
  await call(book+"/"+address,{...place,pincode:"400001"},{},"PUT");
  for (const url of ["/quote","/orders",sessionPath]) {
    const payload = url===sessionPath ? online : basket;
    assert.equal((await call(url,{...payload,slotId:null})).status,400);
    assert.equal((await call(url,{...payload,slotId:"forged"})).status,409);
    assert.equal((await call(url,saved(address,payload))).status,409);
  }
  assert.equal((await call("/orders",basket,{"Idempotency-Key":"bad"})).status,400);
  assert.equal((await call("/orders",basket)).status,201);
  assert.equal(await remaining(call,"110001"),0);
  assert.equal((await call("/orders",{...basket,customer:{...basket.customer,pincode:"110001"}})).status,409);
  assert.deepEqual(counts(db),[149,0]);
});

test("independent processes serialize last-slot races and same-key retries",async t=>{
  const open = setup(t,"cod-test");
  configured({...fixtureWindow,capacity:1});
  const {db,call} = open();
  const urls = await checkoutServers(t);
  const key = attemptKey();
  const post = (url,headers) => fetch(url,{method:"POST",body:JSON.stringify(basket),
    headers:{"Content-Type":"application/json",...headers}});
  const replies = await Promise.all(urls.map(url=>post(url,key)));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,201]);
  assert.deepEqual(await replies[0].json(),await replies[1].json());
  assert.equal(await remaining(call),0);
  const id = db.prepare("SELECT order_id FROM delivery_bookings").get().order_id;
  const operator = open({identify:()=>({role:"dispatch",id:"operator"})});
  assert.equal((await operator.call("/operations/"+id+"/cancel-cod",{})).status,204);
  assert.equal((await operator.call("/operations/"+id+"/cancel-cod",{})).status,409);
  assert.equal((await post(urls[0],key)).status,409);
  assert.equal(await remaining(call),1);
  const race = await Promise.all(urls.map(url=>post(url,attemptKey())));
  assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
  assert.deepEqual(counts(db),[149,0]);
  assert.equal(await remaining(call),0);
});

test("capacity reductions preserve bookings, increases add only the difference, stale workers fail closed",async t=>{
  const open = setup(t,"cod-test");
  configured({...fixtureWindow,capacity:2});
  const old = open();
  const key = attemptKey();
  const order = await (await old.call("/orders",basket,key)).json();
  await old.call("/orders",basket);
  configured({...fixtureWindow,capacity:1});
  const reduced = open();
  assert.equal(await remaining(reduced.call),0);
  assert.equal((await old.call("/orders",basket)).status,503);
  assert.equal((await reduced.call("/orders",basket)).status,409);
  assert.deepEqual(await (await reduced.call("/orders",basket,key)).json(),order);
  assert.equal((await reduced.call("/orders",{...basket,expectedTotal:999},key)).status,409);
  configured({...fixtureWindow,capacity:3});
  const enlarged = open();
  assert.equal(await remaining(enlarged.call),1);
  assert.equal((await enlarged.call("/orders",basket)).status,201);
  assert.equal(await remaining(enlarged.call),0);
  configured({...fixtureWindow,end:"2099-02-01T12:00:00Z"});
  assert.equal((await open().call(slotPath,{pincode:"560034"})).status,503);
});

test("online holds release once on failure and expiry, settlement keeps a place, ownership survives retries",async t=>{
  const open = setup(t,"simulate");
  let actor = customer("alpha"), clock = Date.UTC(2099,0,1);
  configured({...fixtureWindow,capacity:1});
  const options = {identify:()=>actor,now:()=>clock};
  const first = open(options);
  const key = attemptKey();
  const response = await (await first.call(sessionPath,online,key)).json();
  assert.equal(await remaining(first.call),0);
  actor = customer("beta");
  assert.equal((await first.call(sessionPath,online,key)).status,409);
  actor = customer("alpha");
  first.close();
  const {call,db} = open(options);
  assert.deepEqual(await (await call(sessionPath,online,key)).json(),response);
  clock += 1800001;
  assert.equal(await remaining(call),1);
  await call("/simulate/"+response.id,{status:"paid"});
  assert.equal((await call(sessionPath,online,key)).status,409);
  assert.equal(await remaining(call),1);
  for (const status of ["failed","paid"]) {
    const id = (await (await call(sessionPath,online)).json()).id;
    assert.equal(await remaining(call),0);
    for (let i=0;i<2;i++) await call("/simulate/"+id,{status});
    assert.equal(await remaining(call),status==="failed"?1:0);
  }
  assert.deepEqual(counts(db),[149,0]);
});

test("cutoff closes the window and bounds a pending hold across restart",async t=>{
  const open = setup(t,"simulate");
  let clock = Date.parse(fixtureWindow.cutoff)-1000;
  const options = {...signedIn,now:()=>clock};
  const first = open(options);
  const {id} = await (await first.call(sessionPath,online)).json();
  assert.equal(await remaining(first.call),19);
  first.close();
  clock += 1000;
  const {call,db} = open(options);
  assert.equal(await remaining(call),undefined);
  assert.equal((await call("/orders",basket)).status,409);
  assert.equal((await (await call("/checkout/"+id)).json()).status,"expired");
  assert.deepEqual(counts(db),[150,0]);
});

test("a pending sandbox request and its retries create just one session and one hold",async t=>{
  const open = setup(t,"stripe-test");
  configured({...fixtureWindow,capacity:1});
  const first = open(signedIn);
  const key = attemptKey();
  let calls = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  first.stripe.checkout.sessions.create = async () => {
    calls++;
    started.resolve();
    await release.promise;
    return {livemode:false,id:"cs_fixture",url:"https://checkout.stripe.com/fixture"};
  };
  const request = first.call(sessionPath,online,key);
  await started.promise;
  try {
    const retry = await first.call(sessionPath,online,key);
    assert.equal(retry.status,409);
    assert.equal((await retry.json()).error,"checkout_pending");
    assert.equal(await remaining(first.call),0);
  } finally { release.resolve(); }
  const response = await (await request).json();
  assert.ok(response.url);
  first.close();
  const second = open(signedIn);
  second.stripe.checkout.sessions.create = async () => {calls++;throw Error("unexpected");};
  assert.deepEqual(await (await second.call(sessionPath,online,key)).json(),response);
  assert.equal(calls,1);
  assert.deepEqual(counts(second.db),[150,1]);
  assert.equal(second.db.prepare("SELECT count(*) n FROM delivery_bookings").get().n,1);
});

test("additive slot migration preserves pre-slot orders and does not invent a booking",async t=>{
  const open = setup(t,"cod-test");
  const old = open(signedIn);
  const id = randomUUID();
  old.db.prepare("INSERT INTO test_orders VALUES(?,?,?,?,NULL,'test_cod')")
    .run(id,"cod",4700,JSON.stringify({slot:"express",grandTotal:47,lines:[]}));
  old.db.prepare("INSERT INTO customer_orders(order_id,owner) VALUES(?,?)")
    .run(id,(await (await old.call("/account")).json()).id);
  old.db.exec("DROP TABLE delivery_bookings; DROP TABLE slot_config");
  old.close();
  const next = open(signedIn);
  assert.equal(await remaining(next.call),20);
  assert.equal((await (await next.call(historyPath+"/"+id)).json()).window,null);
  assert.equal((await next.call("/orders",basket)).status,201);
  assert.equal(await remaining(next.call),19);
  next.close();
  assert.equal(await remaining(open(signedIn).call),19);
});

test("local dashboard denies guests, other roles, cross-origin requests and production access",async t=>{
  let actor = null;
  const options = {identify:()=>actor};
  const {call} = setup(t,"simulate")(options);
  for (const role of [null,"customer","dispatch","refund"]) {
    actor = role ? {role,id:"fixture"} : null;
    for (const path of ["/admin/","/admin/state","/admin/change"]) {
      const r = await call(path,path.endsWith("change")?{}:undefined,{"x-role":"admin"});
      assert.equal(r.status,role?403:401);
    }
  }
  actor = {role:"admin",id:"fixture"};
  assert.equal((await call("/admin/state",undefined,{origin:"https://other.invalid"})).status,403);
  assert.equal((await call("/admin/change",{})).status,403);
  const prod = setup(t,"disabled")(options);
  assert.equal((await prod.call("/admin/state")).status,404);
});

test("admin edits respect holds and bookings, reject stale writes and survive restart",async t=>{
  const open = setup(t,"simulate");
  let actor = customer("buyer");
  const options = {identify:()=>actor};
  const {call,db,close} = open(options);
  const {id} = await (await call(sessionPath,online)).json();
  actor = {role:"admin",id:"operator"};
  const write = body=>call("/admin/change",body,{"X-ShopEazzy-Admin":"change"});
  const change = {kind:"stock",target:"1",previous:150,value:5,version:0,reason:"Recount"};
  assert.equal((await write({...change,value:0})).status,409);
  assert.equal((await write({...change,value:-1})).status,400);
  assert.equal((await write({...change,reason:" "})).status,400);
  assert.equal((await write({...change,kind:"price",previous:32,value:41})).status,400);
  const capacity = {...change,kind:"capacity",target:"sample",previous:20,value:0};
  assert.equal((await write(capacity)).status,409);
  const results = await Promise.all([write(change),write(change)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[204,409]);
  assert.deepEqual(counts(db),[5,1]);
  assert.equal((await write({...capacity,value:1,version:1})).status,204);
  assert.equal(await remaining(call),0);
  assert.equal((await write({...change,kind:"price",previous:32,value:30,version:2})).status,204);
  assert.equal((await (await call("/quote",{...basket,slotId:"sample"})).json()).error,"slot_unavailable");
  const state = await (await call("/admin/state")).json();
  assert.equal(state.orders[0].id,id);
  assert.equal(state.changes.length,3);
  assert.doesNotMatch(JSON.stringify(state.orders),/customer|address|phone|session|details/);
  assert.equal(JSON.parse(db.prepare("SELECT details FROM test_orders").get().details).grandTotal,47);
  close();
  const next = open(options);
  assert.equal((await (await next.call("/products/1")).json()).price,30);
  assert.deepEqual(counts(next.db),[5,1]);
  assert.equal(await remaining(next.call),0);
  actor = customer("buyer");
  await next.call("/simulate/"+id,{status:"failed"});
  assert.equal(await remaining(next.call),1);
  assert.equal((await (await next.call("/quote",basket)).json()).grandTotal,45);
});

test("local catalogue creation is protected, atomic and persistent",async t=>{
  const open=setup(t,"simulate");
  let actor=null;
  const opts={identify:()=>actor};
  const {call,close}=open(opts);
  const product={name:"Test Rice",unit:"500 g",price:20,mrp:25,onHand:3,cat:"snacks",version:0};
  const create=patch=>call("/admin/products",{...product,...patch},{"X-ShopEazzy-Admin":"change"});
  assert.equal((await create({})).status,401);
  actor={role:"customer",id:"test"};
  assert.equal((await create({})).status,403);
  actor={role:"admin",id:"test"};
  for (const patch of [{price:26},{name:"<img>"},{onHand:-1},{unit:" "},{cat:"unknown"}])
    assert.equal((await create(patch)).status,400);
  const results=await Promise.all([create({}),create({})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const {id}=await results.find(r=>r.ok).json();
  assert.equal((await create({version:1})).status,409);
  close();
  const again=open(opts);
  const saved=await (await again.call("/products/"+id)).json();
  assert.equal(saved.stock,3);
  assert.equal(saved.name,product.name);
  assert.equal((await (await again.call("/admin/state")).json()).changes.length,1);
});
