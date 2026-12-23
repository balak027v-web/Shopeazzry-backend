"use strict";
const express = require("express");
const path = require("node:path");
const {randomBytes} = require("node:crypto");

function start({port=4000, file=path.join(__dirname,"data","local-admin.sqlite"), issue}){
  if (process.env.NODE_ENV === "production" || process.env.DATABASE_URL || process.env.RENDER)
    throw Error("Local development only");
  Object.assign(process.env,{NODE_ENV:"development",CHECKOUT_MODE:"disabled",ORDER_DB_PATH:file,
    FIREBASE_PROJECT_ID:"",STRIPE_SECRET_KEY:"",STRIPE_WEBHOOK_SECRET:"",
    FRONTEND_SUCCESS_URL:"",FRONTEND_CANCEL_URL:"",DELIVERY_WINDOWS:"",DELIVERY_PINCODES:""});
  const outer=express();
  outer.enable("case sensitive routing");
  let code, session, expires=0;
  function renew(){
    session=null;
    code=randomBytes(16).toString("hex");
    issue(code);
  }
  const valid=req=>session && Date.now()<expires &&
    req.headers.cookie?.split(/;\s*/).includes("shopAdmin="+session);
  const {app,db}=require("./server")({identify:req=>valid(req) ? {id:"local-operator",role:"admin"} : null});
  outer.use((req,res,next)=>{
    const host="127.0.0.1:"+req.socket.localPort;
    if(req.headers.host!==host) return res.sendStatus(403);
    if(req.path.startsWith("/admin")){
      res.set({"Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"});
      if(req.method!=="GET" && req.headers.origin!=="http://"+host) return res.sendStatus(403);
      if(session && Date.now()>=expires) renew();
    }
    next();
  });
  outer.get("/admin/login",(_,res)=>res.sendFile(path.join(__dirname,"admin/login.html")));
  outer.get("/admin/login.css",(_,res)=>res.sendFile(path.join(__dirname,"admin/dashboard.css")));
  outer.post("/admin/login",express.urlencoded({extended:false,limit:"1kb"}),(req,res)=>{
    if(!code || req.body?.code!==code) return res.status(401).send('Code invalid or already used. <a href="/admin/login">Try again</a>');
    code=null;
    session=randomBytes(32).toString("hex");
    expires=Date.now()+1800000;
    res.cookie("shopAdmin",session,{httpOnly:true,sameSite:"strict",path:"/admin",maxAge:1800000});
    res.redirect(303,"/admin/");
  });
  outer.post("/admin/logout",(req,res)=>{
    if(valid(req)) renew();
    res.clearCookie("shopAdmin",{path:"/admin"});
    res.sendStatus(204);
  });
  outer.get("/admin/",(req,res,next)=>valid(req)?next():res.redirect("/admin/login"));
  const web=path.join(__dirname,"..","Shopeazzry");
  outer.get("/",(req,res)=>res.sendFile(path.join(web,"index.html")));
  outer.get(/^\/(?:login\.js|styles\.css|images\/[\w-]+\.webp|fonts\/[\w-]+\.woff2)$/,(req,res)=>res.sendFile(path.join(web,req.path)));
  outer.use(app);
  const listener=outer.listen(port,"127.0.0.1",renew);
  listener.on("close",()=>db.close());
  return listener;
}
module.exports=start;
if(require.main===module){
  if(!process.stdout.isTTY) throw Error("Open an interactive terminal to sign in");
  start({issue:code=>console.log("Open http://127.0.0.1:4000/admin/\nOne-time local code:",code)});
}
