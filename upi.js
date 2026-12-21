// Provider boundary. No network implementation until a sandbox is chosen.
// The provider must authenticate the raw event and normalize amounts to paise.
const express = require("express");

function upiGateway(app, provider, lookup, settle) {
  if (!provider) return null;
  if (provider.environment !== "sandbox") throw new Error("Sandbox UPI only");
  const origin = new URL(provider.checkoutOrigin);
  if (origin.protocol !== "https:") throw new Error("HTTPS checkout required");

  app.post("/api/upi/webhook", express.raw({ type: "*/*" }), async (req, res, next) => {
    let event;
    try {
      event = await provider.verifyAndDecode(req.body, req.headers);
    } catch {
      return res.sendStatus(400);
    }
    const row = lookup.get(event?.reference || "");
    if (!row || row.method !== "upi" || !row.session || row.session !== event.session ||
        event.environment !== "sandbox" || event.method !== "upi" ||
        event.currency !== "INR" || event.amount !== row.amount ||
        !["captured", "expired", "failed"].includes(event.status)) return res.sendStatus(400);
    try { settle(event.status === "captured" ? "paid" : event.status, row.id); } catch (error) { return next(error); }
    res.sendStatus(204);
  });

  return async function start(reference, amount, success, cancel) {
    const result = await provider.create({
      reference, amount, currency: "INR", method: "upi", success, cancel,
      idempotencyKey: reference
    });
    if (result.environment !== "sandbox" || !result.id ||
        new URL(result.url).origin !== origin.origin) throw new Error("Invalid UPI session");
    return result;
  };
}
module.exports = upiGateway;
