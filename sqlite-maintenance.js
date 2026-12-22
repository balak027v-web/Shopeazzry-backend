// Operator CLI only. Never mount backups or the database under a static web root.
const { DatabaseSync, backup } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");

function verify(file) {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    const rows = db.prepare("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0].integrity_check !== "ok" ||
        db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Integrity check failed");
    const expected = ["test_orders","inventory","fulfillment","delivery_bookings","customers",
      "customer_orders","saved_addresses","requests","decisions","slot_config","window_identity"];
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (!expected.every(name=>table.get(name))) throw new Error("Incomplete ShopEazzy schema");
  } finally {
    db.close();
  }
}

async function snapshot(source, target) {
  if (!path.isAbsolute(source) || !path.isAbsolute(target) ||
      !target.endsWith(".sqlite") || !fs.statSync(source).isFile()) throw new Error("Invalid path");
  for (const suffix of ["","-wal","-shm","-journal"]) {
    if (fs.existsSync(target+suffix)) throw new Error("Use a fresh destination");
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(target),".shop-copy-"));
  const temporary = path.join(dir,"copy.sqlite");
  try {
    const db = new DatabaseSync(source,{readOnly:true});
    try {
      await backup(db,temporary);
    } finally {
      db.close();
    }
    // Make the standalone copy portable even if the source uses WAL.
    const copy = new DatabaseSync(temporary);
    try {
      if (copy.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
        throw new Error("Could not finalize snapshot");
    } finally {
      copy.close();
    }
    fs.chmodSync(temporary,0o600);
    verify(temporary);
    fs.linkSync(temporary,target); // Atomic publication without replacing an existing file.
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

async function main([action,source,target]) {
  if (action === "backup" && source && !target) return snapshot(process.env.ORDER_DB_PATH,source);
  if (action === "verify" && source && path.isAbsolute(source) && !target) return verify(source);
  if (action === "restore" && source && target) {
    verify(source);
    return snapshot(source,target);
  }
  throw new Error("Invalid arguments");
}
if (require.main === module) {
  process.umask(0o077);
  main(process.argv.slice(2)).then(()=>console.log("Verified SQLite copy or database."),()=>{
    console.error("SQLite operation failed. Check the source, integrity, permissions, space and fresh destination. See DEPLOYMENT.md.");
    process.exitCode = 1;
  });
}
module.exports = {snapshot,verify};
