"use strict";
const byId = id => document.getElementById(id);
const dialog = document.querySelector("dialog");
const buttons = document.querySelectorAll("[data-view]");
let data, change, view = "Inventory", revision = 0;

function add(parent,tag,text) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}
function row(name,sub,detail) {
  const card = add(byId("rows"),"article","");
  const first = add(card,"div","");
  add(first,"h3",name);
  add(first,"p",sub);
  add(card,"p",detail);
  const actions = add(card,"div","");
  actions.className = "actions";
  return actions;
}
function edit(parent,title,kind,target,previous,min,max=Number.MAX_SAFE_INTEGER) {
  const label = {price:"Price (₹)",stock:"On hand",capacity:"Capacity"}[kind];
  const action = add(parent,"button","Edit "+kind);
  action.setAttribute("aria-label","Edit "+kind+" for "+title);
  action.onclick = () => {
    change = {kind,target:String(target),previous,version:data.version};
    byId("editTitle").textContent = title;
    byId("context").textContent = "Current value · "+previous;
    byId("field").textContent = label;
    Object.assign(byId("amount"),{min,max,value:previous});
    byId("reason").value = "";
    byId("error").textContent = "";
    dialog.showModal();
    byId("amount").select();
  };
}
function draw() {
  const rows = byId("rows");
  rows.replaceChildren();
  byId("heading").textContent = view;
  byId("search").hidden = view !== "Inventory";
  for (const button of buttons) button.setAttribute("aria-pressed",String(button.dataset.view===view));
  if (!data) return;
  if (view==="Inventory") {
    const term = byId("search").value.trim().toLowerCase();
    for (const p of data.products) {
      if (!(p.name+" "+p.id).toLowerCase().includes(term)) continue;
      const actions = row(p.emoji+" "+p.name,"SKU "+p.id+" · "+p.unit+" · ₹"+p.price,
        p.onHand+" on hand · "+p.held+" held · "+p.stock+" available");
      edit(actions,p.name,"stock",p.id,p.onHand,p.held);
      edit(actions,p.name,"price",p.id,p.price,1,p.mrp);
    }
  } else if (view==="Windows") {
    if (!data.windows) return add(rows,"p","Delivery windows unavailable. Check the server configuration.");
    for (const w of data.windows) {
      const actions = row(w.id,w.start+" – "+w.end+" · "+w.pins.join(", "),
        w.booked+" booked · "+w.capacity+" capacity · "+(w.closed?"Closed":w.remaining+" remaining"));
      if (!w.closed) edit(actions,w.id,"capacity",w.id,w.capacity,w.booked);
    }
  } else if (view==="Orders") {
    for (const o of data.orders) row(o.id,"₹"+o.amount/100+" · "+o.method+" · "+o.status,
      "Fulfillment · "+(o.dispatch || "Unavailable")+" · Refund decision · "+(o.refund || "Unavailable"));
  } else {
    for (const c of data.changes) row(c.kind+" · "+c.target+" · "+c.previous+" → "+c.value,
      new Date(c.time).toLocaleString()+" · "+c.actor,c.reason);
  }
  if (!rows.childElementCount) add(rows,"p","No matching records.");
}
async function load(message="") {
  const current = ++revision;
  data = null;
  const metrics = byId("metrics");
  metrics.replaceChildren();
  draw();
  byId("status").textContent = "Refreshing…";
  try {
    const res = await fetch("/admin/state",{cache:"no-store",signal:AbortSignal.timeout(8000)});
    if (!res.ok) throw new Error();
    const next = await res.json();
    if (current!==revision) return;
    data = next;
    const sum = key => data.products.reduce((n,p)=>n+p[key],0);
    for (const [text,n] of [["Products",data.products.length],["Available",sum("stock")],["Held",sum("held")],
        ["Sold out",data.products.filter(p=>!p.stock).length]]) add(add(metrics,"div",text),"strong",n);
    byId("status").textContent = message || "Test data only. Orders and activity show the latest 50 records.";
    draw();
  } catch {
    if (current===revision) byId("status").textContent = "Unable to load dashboard. Check access and refresh.";
  }
}
for (const button of buttons) button.onclick = () => {view=button.dataset.view; draw();};
byId("search").oninput = draw;
byId("refresh").onclick = () => load();
byId("cancel").onclick = () => dialog.close();
dialog.oncancel = e => { if (byId("save").disabled) e.preventDefault(); };
byId("editForm").onsubmit = async e => {
  e.preventDefault();
  const value = byId("amount").valueAsNumber;
  const reason = byId("reason").value.trim();
  if (!reason || value===change.previous) {
    byId("error").textContent="Change the value and enter a reason.";
    return;
  }
  byId("save").disabled = byId("cancel").disabled = true;
  let message = "Change unconfirmed. Check activity before retrying.";
  try {
    const res = await fetch("/admin/change",{method:"POST",signal:AbortSignal.timeout(8000),
      headers:{"Content-Type":"application/json","X-ShopEazzy-Admin":"change"},
      body:JSON.stringify({...change,value,reason})});
    if (res.status===204) message = "Change saved.";
    else if (res.status===409) message = "Change blocked. Review current reservations and values.";
  } catch { /* Refresh before another adjustment. */ }
  byId("save").disabled = byId("cancel").disabled = false;
  dialog.close();
  await load(message);
};
load();
