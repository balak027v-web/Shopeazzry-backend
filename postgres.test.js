const test = require("node:test");
const assert = require("node:assert/strict");
const {once} = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const pg = require("./postgres");
const server = require("./server");

test("PostgreSQL URL requires authenticated TLS and rejects connection overrides",()=>{
  for (const v of ["","invalid","postgres://u:p@localhost/db?sslmode=disable","postgres://u:p@localhost/db?options=x"])
    assert.throws(()=>pg.connection(v),/Invalid PostgreSQL/);
  assert.equal(pg.connection("postgres://u:p@fixture.invalid/db?sslmode=require").ssl.rejectUnauthorized,true);
});

// Explicit private Unix socket only. Never read a hosted URL for integration tests.
const socket = process.env.SHOP_TEST_PG_SOCKET;
test("isolated PostgreSQL schema, snapshot transfer and locked HTTP service",{skip:!socket},async t=>{
  assert.ok(path.isAbsolute(socket));
  const config = {host:socket,user:"fixture",database:"postgres"};
  const root = pg.poolFor(config);
  const name = "fixture_"+randomUUID().replaceAll("-","");
  await root.query("CREATE DATABASE "+name);
  const pool = pg.poolFor({...config,database:name});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"transfer-"));
  t.after(async()=>{
    await pool.end();
    await root.query("DROP DATABASE "+name);
    await root.end();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const file = path.join(dir,"source.sqlite");
  Object.assign(process.env,{NODE_ENV:"development",CHECKOUT_MODE:"disabled",ORDER_DB_PATH:file,
    STRIPE_SECRET_KEY:"",STRIPE_WEBHOOK_SECRET:"",FIREBASE_PROJECT_ID:"",
    DELIVERY_PINCODES:"560034",DELIVERY_WINDOWS:JSON.stringify([{id:"am",pins:["560034"],capacity:3,
      cutoff:"2099-01-01T06:00:00Z",start:"2099-01-01T07:00:00Z",end:"2099-01-01T08:00:00Z"}])});
  const {db} = server();
  db.exec(`INSERT INTO customers VALUES('owner','buyer');
    INSERT INTO saved_addresses VALUES('home','owner','Fixture Street','560034');
    INSERT INTO test_orders VALUES('sample','cod',4700,'{"lines":[],"grandTotal":47}',NULL,'test_cod');
    INSERT INTO customer_orders VALUES('sample','owner',NULL);
    INSERT INTO fulfillment VALUES('sample','deducted',NULL,'ready','none');
    INSERT INTO delivery_bookings VALUES('sample','am','2099-01-01T07:00:00Z','2099-01-01T08:00:00Z','key','hash',NULL);
    INSERT INTO product_prices VALUES(1,31);
    UPDATE inventory SET held=1 WHERE sku=1`);
  await assert.rejects(pg.initialize(pool,file),/active holds/);
  db.exec("UPDATE inventory SET on_hand=149,held=0 WHERE sku=1");
  db.close();
  await pg.initialize(pool,file);
  await assert.rejects(pg.initialize(pool));
  process.env.NODE_ENV="production";
  process.env.FIREBASE_PROJECT_ID="fixture-project";
  const postgres = await pg.open(pool);
  const {app} = server({postgres,identify:req=>req.headers.fixture ? {role:"customer",id:req.headers.fixture} : null});
  const listener = app.listen(0,"127.0.0.1");
  await once(listener,"listening");
  const call = (route,fixture,method="GET",body)=>fetch("http://127.0.0.1:"+listener.address().port+"/api/"+route,
    {method,headers:{"Content-Type":"application/json",...(fixture?{fixture}:{})},body:JSON.stringify(body)});
  try {
    assert.equal((await call("health")).status,200);
    const product = await (await call("products/1")).json();
    assert.equal(product.stock,149);
    assert.equal(product.price,31);
    assert.equal((await call("orders","buyer","POST",{})).status,503);
    assert.equal((await call("account/orders")).status,401);
    assert.equal((await call("account/orders/sample","other")).status,404);
    assert.equal((await (await call("account/orders/sample","buyer")).json()).delivery,"ready");
    assert.equal((await call("account/addresses/home","other","DELETE")).status,404);
    assert.equal((await call("account/addresses/home","buyer","PUT",{address:"Updated Fixture",pincode:"560034"})).status,200);
    const slots = await (await call("delivery-slots",null,"POST",{pincode:"560034"})).json();
    assert.equal(slots.slots[0].remaining,2);
    const results = await Promise.all(Array.from({length:6},()=>call("account","concurrent").then(r=>r.json())));
    assert.ok(results[0].id);
    assert.equal(new Set(results.map(r=>r.id)).size,1);
    const reopened = await pg.open(pool);
    assert.equal((await reopened.prepare("SELECT address FROM saved_addresses WHERE id=?").get("home")).address,"Updated Fixture");
  } finally { listener.close(); }
});
