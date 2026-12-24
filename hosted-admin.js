"use strict";
const express=require("express");
const {randomBytes}=require("node:crypto");
const pg=require("./postgres");
const store=require("./admin-store");
const path=require("node:path");
const fs=require("node:fs");
const origin="https://admin.shopeazzy.com";
function create({pool,verify,project,uid,key}){
  if(!uid || uid.trim()!==uid || !project || !key) throw Error("Missing staff configuration");
  const app=express();
  app.disable("x-powered-by");
  const file=name=>path.join(__dirname,"admin",name);
  const html=fs.readFileSync(file("index.html"),"utf8")
    .replace('href="/"','href="https://shopeazzy.com/"').replace("Local storefront","Storefront")
    .replace(/<button data-view="(Orders|Windows)">[^<]+<\/button>/g,"");
  let session,until=0;
  const authorized=req=>Date.now()<until && req.headers.cookie?.split(/;\s*/).includes("__Host-admin="+session);
  const route=handler=>(req,res,next)=>Promise.resolve(handler(req,res)).catch(next);
  app.use((req,res,next)=>{
    res.set({"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin",
      "Content-Security-Policy":"default-src 'self'; connect-src 'self' https://identitytoolkit.googleapis.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
    next();
  });
  app.get("/health",route(async(req,res)=>{
    await pool.query("SELECT sku FROM admin_products LIMIT 1");
    res.json({status:"ok"});
  }));
  app.use((req,res,next)=>{
    if("https://"+req.get("host")!==origin || req.get("X-Forwarded-Proto")!=="https" ||
      (req.method!=="GET" && req.get("Origin")!==origin)) return res.sendStatus(403);
    next();
  });
  app.get("/",(_,res)=>res.redirect("/admin/"));
  app.get("/admin/config",(_,res)=>res.json({key}));
  for(const name of ["dashboard.css","signin.js","hosted-login.html"])
    app.get(name==="hosted-login.html"?"/admin/login":"/admin/"+name,(_,res)=>res.sendFile(file(name)));
  app.post("/admin/session",route(async(req,res)=>{
    const actor=await verify(req);
    if(actor?.id!=="firebase:"+project+":"+uid) return res.sendStatus(403);
    session=randomBytes(32).toString("hex");
    until=Date.now()+900000;
    res.cookie("__Host-admin",session,{secure:true,httpOnly:true,sameSite:"strict",path:"/",maxAge:900000});
    res.sendStatus(204);
  }));
  app.get("/admin/",(req,res)=>authorized(req)?res.send(html):res.redirect("/admin/login"));
  app.use((req,res,next)=>authorized(req)?next():res.sendStatus(401));
  app.get("/admin/dashboard.js",(_,res)=>res.sendFile(file("dashboard.js")));
  app.post("/admin/logout",(_,res)=>{
    until=0;
    res.clearCookie("__Host-admin",{secure:true,path:"/"});
    res.sendStatus(204);
  });
  app.get("/admin/state",route(async(req,res)=>{
    let data;
    await pg.transaction(pool,async c=>{
      await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      data=await store.state(c);
    });
    res.json(data);
  }));
  app.post(["/admin/products","/admin/change"],express.json({limit:"4kb"}),route(async(req,res)=>{
    if(req.get("X-ShopEazzy-Admin")!=="change" || !authorized(req)) return res.sendStatus(403);
    const add=req.path==="/admin/products";
    let result;
    await pg.transaction(pool,async c=>{result=await store.write(c,uid,req.body,add)});
    if(add) res.status(201).json(result);
    else res.sendStatus(204);
  }));
  app.use((err,req,res,next)=>res.sendStatus([400,409,413].includes(err.status)?err.status:503));
  return app;
}
async function main(env){
  if(env.NODE_ENV!=="production" || env.CHECKOUT_MODE!=="disabled" || !env.FIREBASE_PROJECT_ID ||
    env.STRIPE_SECRET_KEY || env.STRIPE_WEBHOOK_SECRET || env.ORDER_DB_PATH) throw Error();
  const pool=pg.poolFor(pg.connection(env.DATABASE_URL));
  const project=env.FIREBASE_PROJECT_ID;
  const app=create({pool,project,uid:env.ADMIN_FIREBASE_UID,key:env.FIREBASE_WEB_API_KEY,
    verify:require("./firebase")(project,undefined,true)});
  await store.state(pool);
  app.listen(Number(env.PORT||4000),"0.0.0.0");
}
if(require.main===module) main(process.env).catch(()=>{console.error("Check admin environment, PostgreSQL schema and TLS.");process.exit(1)});
module.exports=create;
