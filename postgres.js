const {Pool,types} = require("pg");
const fs = require("node:fs");
const path = require("node:path");
const catalog = require("./data/products.json");
const {configuration} = require("./slots");
const {createHash} = require("node:crypto");

function connection(value) {
  // Parse only connection fields. Never let URL options override TLS verification.
  try {
    const url = new URL(value);
    if (!["postgresql:","postgres:"].includes(url.protocol) || !url.username ||
        !url.password || !url.hostname || !url.pathname.slice(1) || url.hash ||
        [...url.searchParams.keys()].some(k=>!["sslmode","channel_binding"].includes(k)) ||
        ![null,"require","verify-full"].includes(url.searchParams.get("sslmode"))) throw Error();
    return {host:url.hostname,port:Number(url.port||5432),database:decodeURIComponent(url.pathname.slice(1)),
      user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),
      ssl:{rejectUnauthorized:true},enableChannelBinding:true};
  } catch { throw Error("Invalid PostgreSQL connection settings"); }
}

function poolFor(options) {
  const pool = new Pool({...options,max:3,connectionTimeoutMillis:10000,idleTimeoutMillis:15000,
    onConnect:client=>client.query("SET search_path TO shopeazzy; SET statement_timeout='15s'"),
    types:{getTypeParser(oid,format) {
      if (oid !== 20) return types.getTypeParser(oid,format);
      return text=>{
        const n = Number(text);
        if (!Number.isSafeInteger(n)) throw Error("Unsafe database integer");
        return n;
      };
    }}});
  pool.on("error",()=>console.error("PostgreSQL connection interrupted"));
  return pool;
}

async function transaction(pool,work) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await work(c);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(()=>{});
    throw err;
  } finally { c.release(); }
}

// Import only a current, offline SQLite snapshot into a fresh private schema.
async function importSnapshot(c,file) {
  require("./sqlite-maintenance").verify(file);
  const db = new (require("node:sqlite").DatabaseSync)(file,{readOnly:true});
  try {
    if (db.prepare("SELECT 1 FROM inventory WHERE held<>0").get() ||
        db.prepare("SELECT 1 FROM fulfillment WHERE state='held'").get() ||
        db.prepare("SELECT 1 FROM test_orders WHERE status IN ('pending','simulating')").get())
      throw Error("Resolve active holds before transfer");
    for (const table of ["customers","saved_addresses","test_orders","inventory","customer_orders",
        "fulfillment","decisions","requests","admin_changes","product_prices","delivery_bookings",
        "window_identity","window_limits","slot_config"]) {
      const cols = (await c.query("SELECT * FROM "+table+" LIMIT 0")).fields
        .map(f=>f.name).filter(n=>n!=="rowid");
      const names = cols.join(",");
      const rows = db.prepare("SELECT "+names+" FROM "+table+" ORDER BY rowid");
      const sql = "INSERT INTO "+table+"("+names+") VALUES("+cols.map((_,i)=>"$"+(i+1)).join(",")+")";
      let count = 0;
      for (const row of rows.iterate()) {
        await c.query(sql,cols.map(name=>row[name]));
        count++;
      }
      if ((await c.query("SELECT count(*) AS n FROM "+table)).rows[0].n !== count) throw Error("Incomplete import");
    }
    await c.query("SELECT setval(pg_get_serial_sequence('admin_changes','seq'),coalesce(max(seq),0)+1,false) FROM admin_changes");
  } finally { db.close(); }
}

async function initialize(pool,source) {
  await transaction(pool,async c=>{
    await c.query(fs.readFileSync(path.join(__dirname,"postgres.sql"),"utf8"));
    if (source) await importSnapshot(c,source);
    else await c.query("INSERT INTO inventory(sku,on_hand) SELECT * FROM unnest($1::bigint[],$2::bigint[])",
      [catalog.map(p=>p.id),catalog.map(p=>p.stock)]);
    if (!(await c.query("SELECT 1 FROM inventory LIMIT 1")).rowCount) throw Error("Missing inventory");
  });
}

async function open(pool) {
  const windows = configuration();
  const revision = createHash("sha256").update(JSON.stringify([windows,process.env.DELIVERY_PINCODES])).digest("hex");
  await transaction(pool,async c=>{
    if (!(await c.query("SELECT 1 FROM schema_version WHERE version=1")).rowCount) throw Error("Unsupported schema");
    if (!(await c.query("SELECT 1 FROM inventory LIMIT 1")).rowCount) throw Error("Missing inventory");
    for (const w of windows || []) {
      await c.query("INSERT INTO window_identity VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[w.id,w.start,w.end]);
    }
    await c.query("INSERT INTO slot_config VALUES(1,$1) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision",[revision]);
  });

  // Shared account/history queries contain only positional placeholders.
  function prepare(sql) {
    let index = 0;
    const text = sql.replace(/\?/g,()=>"$"+(++index));
    return {
      get:async (...args)=>(await pool.query(text,args)).rows[0],
      all:async (...args)=>(await pool.query(text,args)).rows,
      run:async (...args)=>({changes:(await pool.query(text,args)).rowCount})
    };
  }
  async function products() {
    if(process.env.ADMIN_CATALOG==="enabled") return (await require("./admin-store").products(pool)).map(({onHand,held,...p})=>p);
    const {rows} = await pool.query("SELECT sku,on_hand-held AS stock,price FROM inventory LEFT JOIN product_prices USING(sku)");
    const levels = new Map(rows.map(r=>[r.sku,r]));
    return catalog.map(p=>({...p,stock:levels.get(p.id)?.stock??0,price:levels.get(p.id)?.price??p.price}));
  }
  async function available(pin) {
    const unavailable = ()=>{throw Object.assign(Error("Windows unavailable"),{code:"slots_unconfigured",status:503});};
    if (!windows) unavailable();
    const {rows} = await pool.query(`SELECT i.*,l.capacity,
      (SELECT count(*) FROM delivery_bookings b JOIN fulfillment f ON f.id=b.order_id
        WHERE b.window_id=i.id AND f.state IN ('held','deducted')) AS booked
      FROM window_identity i JOIN slot_config s ON s.singleton=1 AND s.revision=$1
      LEFT JOIN window_limits l ON l.window_id=i.id AND l.revision=s.revision`,[revision]);
    const byId = new Map(rows.map(r=>[r.id,r]));
    return windows.filter(w=>w.pins.includes(pin) && Date.now()<Date.parse(w.cutoff)).map(w=>{
      const row = byId.get(w.id);
      if (!row || row.starts!==w.start || row.ends!==w.end) unavailable();
      return {id:w.id,start:w.start,end:w.end,remaining:Math.max(0,(row.capacity??w.capacity)-row.booked)};
    }).sort((a,b)=>a.start.localeCompare(b.start));
  }
  return {postgres:true,prepare,close:()=>pool.end(),stock:{products,slots:{available}}};
}

module.exports = {connection,poolFor,initialize,open,transaction};
if (require.main===module) {
  (async()=>{
    const [, ,action,file] = process.argv;
    const fresh = action==="init" && process.argv.length===3;
    if (!fresh && !(action==="import" && file && path.isAbsolute(file))) throw Error();
    const pool = poolFor(connection(process.env.DATABASE_URL));
    try { await initialize(pool,file); console.log("ShopEazzy PostgreSQL schema initialized"); }
    finally { await pool.end(); }
  })().catch(()=>{console.error("Initialization failed. Check TLS, fresh schema, permissions and snapshot readiness.");process.exitCode=1;});
}
