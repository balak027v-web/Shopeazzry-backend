const test = require("node:test");
const assert = require("node:assert/strict");
const {spawn,spawnSync} = require("node:child_process");
const {once} = require("node:events");
const {DatabaseSync} = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"shop-deployment-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return {NODE_ENV:"production",CHECKOUT_MODE:"disabled",ORDER_DB_PATH:path.join(dir,"store.sqlite")};
}
const args = ["server.js","--checkout-disabled"];
function cli(env,...argv) {
  return spawnSync(process.execPath,["sqlite-maintenance.js",...argv],{env,cwd:__dirname,timeout:10000}).status;
}

async function launch(t,env) {
  const socket = net.createServer();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const port = socket.address().port;
  socket.close();
  await once(socket,"close");
  const child = spawn(process.execPath,args,{cwd:__dirname,env:{...env,PORT:String(port)}});
  const exit = once(child,"exit");
  t.after(async()=>{ if (child.exitCode === null) child.kill(); await exit; });
  await Promise.race([once(child.stdout,"data",{signal:AbortSignal.timeout(10000)}),
    exit.then(()=>{throw Error("Service exited before readiness");})]);
  return {
    call:(route,options)=>fetch("http://127.0.0.1:"+port+route,options),
    stop:async()=>{child.kill("SIGTERM"); assert.deepEqual(await exit,[0,null]);}
  };
}

test("locked startup rejects unsafe settings and missing persistent storage",t=>{
  const env = fixture(t);
  for (const change of [{NODE_ENV:"development"},{PORT:"not-a-port"},{CHECKOUT_MODE:"cod-test"},
      {CHECKOUT_MODE:""},{ORDER_DB_PATH:""},{ORDER_DB_PATH:"./temp.sqlite"},
      {ORDER_DB_PATH:path.join(env.ORDER_DB_PATH,"missing.sqlite")},{REQUIRE_EXISTING_DB:"1"}]) {
    const result = spawnSync(process.execPath,args,{cwd:__dirname,env:{...env,...change},timeout:3000});
    assert.equal(result.status,1);
    assert.equal(fs.existsSync(env.ORDER_DB_PATH),false);
  }
});

test("full locked service uses SQLite, confines public routes and restores a native online backup",async t=>{
  const env = fixture(t);
  const {call,stop} = await launch(t,env);
  assert.equal((await (await call("/api/health")).json()).status,"ok");
  assert.equal((await (await call("/api/checkout")).json()).mode,"disabled");
  for (const origin of ["https://shopeazzy.com","https://www.shopeazzy.com"]) {
    const res = await call("/api/products",{headers:{origin}});
    assert.equal(res.headers.get("access-control-allow-origin"),origin);
    assert.equal((await res.json()).count,30);
    const preflight = await call("/api/serviceability",{method:"OPTIONS",headers:{
      origin,"access-control-request-method":"POST","access-control-request-headers":"content-type"}});
    assert.equal(preflight.status,204);
    assert.equal(preflight.headers.get("access-control-allow-origin"),origin);
  }
  for (const origin of ["https://untrusted.invalid","http://localhost:5500"]) {
    const res = await call("/api/categories",{headers:{origin}});
    assert.equal(res.headers.has("access-control-allow-origin"),false);
  }
  for (const url of ["/api/orders","/api/quote","/api/create-checkout-session"])
    assert.equal((await call(url,{method:"POST"})).status,503);
  for (const url of ["/api/account","/api/account/orders","/api/checkout/unknown","/data/orders.json","/.env"])
    assert.equal((await call(url)).status,404);
  for (const url of ["/api/operations/unknown/dispatch","/api/stripe/webhook","/api/upi/webhook","/api/simulate/unknown"])
    assert.equal((await call(url,{method:"POST"})).status,404);

  const source = new DatabaseSync(env.ORDER_DB_PATH);
  const file = env.ORDER_DB_PATH+".backup.sqlite";
  const restored = env.ORDER_DB_PATH+".restored.sqlite";
  try {
    source.exec("UPDATE inventory SET on_hand=42 WHERE sku=1; BEGIN IMMEDIATE; UPDATE inventory SET on_hand=12 WHERE sku=1");
    assert.equal(cli(env,"backup",file),0);
    source.exec("COMMIT");
    assert.equal(cli(env,"verify",file),0);
    assert.equal(cli(env,"backup",file),1);
    assert.equal((await (await call("/api/products/1")).json()).stock,12);
    source.exec("DELETE FROM inventory");
    assert.equal((await call("/api/health")).status,503);
  } finally {source.close();}
  await stop();
  assert.equal(cli(env,"restore",file,env.ORDER_DB_PATH),1);
  assert.equal(cli(env,"restore",file,restored),0);
  assert.equal(cli(env,"restore",file,restored),1);
  const second = await launch(t,{...env,ORDER_DB_PATH:restored,REQUIRE_EXISTING_DB:"1"});
  assert.equal((await (await second.call("/api/products/1")).json()).stock,42);
  assert.equal((await second.call("/api/health")).status,200);
  await second.stop();
  fs.writeFileSync(file,"corrupt fixture");
  assert.equal(cli(env,"verify",file),1);
  assert.equal(cli(env,"restore",file,restored+".new.sqlite"),1);
});

test("Firebase opt-in keeps locked checkout and admin closed",async t=>{
  const {call} = await launch(t,{...fixture(t),FIREBASE_PROJECT_ID:"store-fixture"});
  assert.equal((await call("/api/account")).status,401);
  assert.equal((await call("/api/account/orders",{headers:{authorization:"Bearer invalid"}})).status,401);
  assert.equal((await call("/admin/")).status,404);
  assert.equal((await call("/api/orders",{method:"POST"})).status,503);
});
