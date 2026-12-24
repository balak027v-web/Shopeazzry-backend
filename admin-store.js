"use strict";
const catalog=require("./data/products.json");
const invalid=status=>{throw Object.assign(Error("Rejected"),{status})};
const valid=(s,max)=>typeof s==="string" && s===s.trim() && s.length<=max &&
  /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .%()+,/-]*$/u.test(s);
const integer=x=>Number.isSafeInteger(x)&&x>=0&&x<=1000000;
async function products(c){
  const {rows}=await c.query(`SELECT i.sku AS id,i.on_hand AS "onHand",i.held,
    i.on_hand-i.held AS stock,coalesce(p.price,a.price) AS price,a.name,a.unit,a.cat,a.mrp
    FROM inventory i LEFT JOIN product_prices p USING(sku)
    LEFT JOIN admin_products a USING(sku) ORDER BY i.sku DESC`);
  const map=new Map(rows.map(r=>[r.id,r]));
  return catalog.map(p=>{
    const r=map.get(p.id);
    if(!r || r.name!=null) throw Error("Catalogue mismatch");
    return {...p,onHand:r.onHand,held:r.held,stock:r.stock,price:r.price??p.price};
  }).concat(rows.filter(r=>r.name!=null).map(r=>({...r,emoji:"📦"})));
}
async function state(c){
  const changes=(await c.query("SELECT * FROM admin_changes ORDER BY seq DESC LIMIT 50")).rows;
  return {version:changes[0]?.seq??0,products:await products(c),changes,hosted:true};
}
async function write(c,actor,body,create){
  await c.query("SELECT pg_advisory_xact_lock(714023)");
  const {version,products:all}=await state(c);
  if(body?.version!==version) invalid(409);
  let {kind,target,previous,value,reason}=body;
  if(create){
    const {name,unit,cat,price,mrp,onHand}=body;
    if(!valid(name,80)||!valid(unit,24)||!catalog.some(p=>p.cat===cat)||
       ![price,mrp,onHand].every(integer)||!price||price>mrp) invalid(400);
    if(all.some(p=>p.name.toLowerCase()===name.toLowerCase()&&p.unit.toLowerCase()===unit.toLowerCase())) invalid(409);
    const {id}=(await c.query("SELECT greatest(9999,max(sku))+1 id FROM inventory")).rows[0];
    await c.query("INSERT INTO inventory(sku,on_hand) VALUES($1,$2)",[id,onHand]);
    await c.query("INSERT INTO admin_products VALUES($1,$2,$3,$4,$5,$6)",[id,name,unit,cat,price,mrp]);
    kind="product";target=String(id);previous=0;value=onHand;reason="Opening stock";
  }else{
    const p=all.find(p=>String(p.id)===target);
    if(!p||!integer(value)||value===previous||!valid(reason,120)) invalid(400);
    if(kind==="price"){
      if(value<1||value>p.mrp) invalid(400);
      if(previous!==p.price) invalid(409);
      await c.query("INSERT INTO product_prices VALUES($1,$2) ON CONFLICT(sku) DO UPDATE SET price=excluded.price",[p.id,value]);
    }else if(kind==="stock"){
      if(previous!==p.onHand || !(await c.query("UPDATE inventory SET on_hand=$1 WHERE sku=$2 AND on_hand=$3 AND held<=$1 RETURNING sku",[value,p.id,previous])).rows.length) invalid(409);
    }else invalid(400);
  }
  await c.query("INSERT INTO admin_changes(actor,kind,target,previous,value,reason,time) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [actor,kind,target,previous,value,reason,Date.now()]);
  return {id:Number(target)};
}
module.exports={products,state,write};
