// PawPortal on-site checkout (Square Web Payments — card entry stays on our domain).
//   GET  -> public config for the Square card form.
//   POST -> re-prices the cart from the table below, creates a Square order, then charges the card.
//
// Netlify -> Environment variables:
//   SQUARE_ACCESS_TOKEN    secret access token (sandbox or production)
//   SQUARE_LOCATION_ID     PawPortal location that receives the orders
//   SQUARE_APPLICATION_ID  application ID (public — "sandbox-sq0idb-..." in test, "sq0idp-..." when live)
//   SQUARE_ENV             "sandbox" or "production"
import { randomUUID } from "node:crypto";

export const config = { path: "/.netlify/functions/pay" };

// Server-authoritative prices in cents (keep in sync with data/catalog.json).
const BUNDLES = {
  "1": { label: "PawPortal Cat Toy — 1-pack", cents: 4299 },
  "2": { label: "PawPortal Cat Toy — 2-pack", cents: 8170 },
  "3": { label: "PawPortal Cat Toy — 3-pack", cents: 11610 },
};
const ADDONS = {
  ship_protect: { label: "Shipping Protection", cents: 295 },
  warranty: { label: "30-Day Warranty", cents: 295 },
  mystery: { label: "Mystery Gift", cents: 995 },
};
const CURRENCY = "USD";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const clean = (v, n = 200) => String(v ?? "").trim().slice(0, n);
const ascii = (s) => (s || "").replace(/[^\x21-\x7E]/g, "");
const FRIENDLY = {
  CARD_DECLINED: "Your card was declined. Please try another card.",
  GENERIC_DECLINE: "Your card was declined. Please try another card.",
  INSUFFICIENT_FUNDS: "Your card was declined for insufficient funds.",
  CVV_FAILURE: "The security code (CVV) is incorrect.",
  ADDRESS_VERIFICATION_FAILURE: "The billing ZIP code does not match your card.",
  INVALID_EXPIRATION: "The card expiration date is invalid.",
  EXPIRATION_FAILURE: "The card is expired.",
  INVALID_CARD: "The card number is invalid.",
  INVALID_POSTAL_CODE: "The ZIP / postal code is invalid.",
};

export default async (req) => {
  const token = ascii(process.env.SQUARE_ACCESS_TOKEN);
  const locationId = ascii(process.env.SQUARE_LOCATION_ID);
  const appId = ascii(process.env.SQUARE_APPLICATION_ID);
  const env = (process.env.SQUARE_ENV || "sandbox").toLowerCase() === "production" ? "production" : "sandbox";

  if (req.method === "GET") {
    if (!appId || !locationId) return json(500, { error: "Checkout is not configured yet." });
    return json(200, { applicationId: appId, locationId, env });
  }
  if (req.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!token || !locationId) return json(500, { error: "Checkout is not configured yet." });

  let body;
  try { body = await req.json(); } catch { return json(400, { error: "Bad request." }); }
  const c = body?.customer || {};
  const a = c.address || {};
  const required = { email: c.email, firstName: c.firstName, lastName: c.lastName, line1: a.line1, city: a.city, zip: a.zip, country: a.country };
  for (const [, v] of Object.entries(required)) if (!clean(v)) return json(400, { error: "Please fill in your contact and shipping details." });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) return json(400, { error: "Please enter a valid email address." });
  if (!clean(body.sourceId, 500)) return json(400, { error: "Missing payment details." });

  const cart = body.cart || {};
  const bundle = BUNDLES[String(cart.bundle)];
  if (!bundle) return json(400, { error: "Your cart is empty." });
  const addonIds = Array.isArray(cart.addons) ? cart.addons.filter((id) => ADDONS[id]) : [];

  const lineItems = [{ name: bundle.label, quantity: "1", base_price_money: { amount: bundle.cents, currency: CURRENCY } }];
  let total = bundle.cents;
  for (const id of addonIds) { lineItems.push({ name: ADDONS[id].label, quantity: "1", base_price_money: { amount: ADDONS[id].cents, currency: CURRENCY } }); total += ADDONS[id].cents; }

  if (Number(body.expectedTotal) !== total) return json(409, { error: "Prices have changed — please review your order and try again." });

  const host = env === "production" ? "https://connect.squareup.com" : "https://connect.squareupsandbox.com";
  const sq = (path, payload) => fetch(`${host}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Square-Version": "2026-09-16" },
    body: JSON.stringify(payload),
  }).then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }));

  const address = {
    address_line_1: clean(a.line1), address_line_2: clean(a.line2) || undefined,
    locality: clean(a.city, 100), administrative_district_level_1: clean(a.state, 100) || undefined,
    postal_code: clean(a.zip, 20), country: clean(a.country, 2).toUpperCase(),
    first_name: clean(c.firstName, 80), last_name: clean(c.lastName, 80),
  };
  const ref = `PP-${Date.now().toString(36).toUpperCase()}`;
  const order = {
    location_id: locationId, reference_id: ref, line_items: lineItems,
    fulfillments: [{ type: "SHIPMENT", state: "PROPOSED", shipment_details: { shipping_note: "Free Shipping", recipient: { display_name: `${clean(c.firstName,80)} ${clean(c.lastName,80)}`.trim(), email_address: clean(c.email), phone_number: clean(c.phone, 30) || undefined, address } } }],
  };

  const o = await sq("/v2/orders", { idempotency_key: randomUUID(), order });
  if (!o.ok || !o.data.order) { console.error("CreateOrder failed", o.status, JSON.stringify(o.data.errors || o.data)); return json(502, { error: "We could not create your order. Please try again." }); }
  const amt = o.data.order.total_money?.amount;
  if (amt !== total) { console.error("Total mismatch", amt, total); return json(502, { error: "We could not create your order. Please try again." }); }

  const p = await sq("/v2/payments", {
    idempotency_key: randomUUID(), source_id: clean(body.sourceId, 500),
    amount_money: { amount: amt, currency: CURRENCY }, order_id: o.data.order.id, location_id: locationId, autocomplete: true,
    buyer_email_address: clean(c.email), shipping_address: address,
    billing_address: { postal_code: clean(body.billingZip || a.zip, 20), country: address.country },
    reference_id: ref, note: `PawPortal order ${ref}`,
  });
  if (!p.ok || !p.data.payment) {
    const code = p.data.errors?.[0]?.code;
    await fetch(`${host}/v2/orders/${o.data.order.id}`, { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Square-Version": "2026-09-16" }, body: JSON.stringify({ idempotency_key: randomUUID(), order: { location_id: locationId, version: o.data.order.version, state: "CANCELED" } }) }).catch(() => {});
    console.error("CreatePayment failed", p.status, JSON.stringify(p.data.errors || p.data));
    return json(402, { error: FRIENDLY[code] || "Your payment could not be processed. Please check your card details and try again." });
  }
  return json(200, { ok: true, orderNumber: ref, receiptUrl: p.data.payment.receipt_url || null });
};
