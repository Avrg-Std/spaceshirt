import { readFileSync } from "node:fs";

const base = process.env.POS_VERIFY_BASE || "http://localhost:3100";
const env = Object.fromEntries(
  readFileSync(".env.local", "utf8")
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#") && line.includes("="))
    .map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^"|"$/g, "")];
    })
);

async function json(path, options = {}) {
  const response = await fetch(`${base}${path}`, options);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

const login = await fetch(`${base}/api/admin/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
if (!login.ok) throw new Error(`admin login failed ${login.status}`);

const pin = "2468";
const existing = await json("/api/admin/pos-attendants", { headers: { cookie } });
const attendant = (existing.body.attendants ?? []).find((item) => item.name === "POS Verify");
const saved = await json("/api/admin/pos-attendants", {
  method: "POST",
  headers: { "Content-Type": "application/json", cookie },
  body: JSON.stringify({
    id: attendant?.id,
    name: "POS Verify",
    outlet: "Main Outlet",
    pin,
    active: true,
  }),
});
if (saved.status !== 200) throw new Error(`attendant save failed ${JSON.stringify(saved.body)}`);

const session = await json("/api/pos/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ attendantId: saved.body.attendant.posId, pin }),
});
if (session.status !== 200) throw new Error(`pos login failed ${JSON.stringify(session.body)}`);
const auth = { Authorization: `Bearer ${session.body.token}`, "Content-Type": "application/json" };

const catalog = await json("/api/pos/catalog", { headers: auth });
if (catalog.status !== 200) throw new Error(`catalog failed ${JSON.stringify(catalog.body)}`);

const products = catalog.body.products;
const target = products
  .flatMap((product) => product.sizes.map((size) => ({ product, size })))
  .find((line) => line.size.quantity >= 1);
if (!target) throw new Error("No in-stock size found");

const before = target.size.quantity;
const saleKey = `verify-${Date.now()}`;
const sale = await json("/api/pos/sales", {
  method: "POST",
  headers: auth,
  body: JSON.stringify({
    saleKey,
    paymentMethod: "Cash",
    items: [{ stockId: target.size.stockId, quantity: 1 }],
  }),
});
console.log("sale", sale.status, sale.body.sale?.orderId, sale.body.error ?? "");

const afterCatalog = await json("/api/pos/catalog", { headers: auth });
const after = afterCatalog.body.products
  .flatMap((product) => product.sizes)
  .find((size) => size.stockId === target.size.stockId);
console.log("stock before/after", before, after?.quantity ?? 0);

const retry = await json("/api/pos/sales", {
  method: "POST",
  headers: auth,
  body: JSON.stringify({
    saleKey,
    paymentMethod: "Cash",
    items: [{ stockId: target.size.stockId, quantity: 1 }],
  }),
});
console.log("retry", retry.status, "duplicate", retry.body.duplicate);

const afterRetryCatalog = await json("/api/pos/catalog", { headers: auth });
const afterRetry = afterRetryCatalog.body.products
  .flatMap((product) => product.sizes)
  .find((size) => size.stockId === target.size.stockId);
console.log("stock after retry", afterRetry?.quantity ?? 0);

if (sale.body.sale) {
  const voided = await json(`/api/pos/sales/${sale.body.sale.id}/void`, { method: "POST", headers: auth });
  console.log("void", voided.status, voided.body.sale?.status, voided.body.error ?? "");
  const restoredCatalog = await json("/api/pos/catalog", { headers: auth });
  const restored = restoredCatalog.body.products
    .flatMap((product) => product.sizes)
    .find((size) => size.stockId === target.size.stockId);
  console.log("stock after void", restored?.quantity ?? 0);
}

// Concurrent last-item race: POS vs online checkout.
const raceCatalog = await json("/api/pos/catalog", { headers: auth });
const last = raceCatalog.body.products
  .flatMap((product) => product.sizes.map((size) => ({ product, size })))
  .find((line) => line.size.quantity === 1);
if (last) {
  const websiteProducts = await json("/api/products");
  const websiteList = websiteProducts.body.products ?? websiteProducts.body;
  const websiteProduct = (Array.isArray(websiteList) ? websiteList : []).find(
    (product) => product.title === last.product.title
  );
  const [posRace, onlineRace] = await Promise.all([
    json("/api/pos/sales", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        saleKey: `race-${Date.now()}`,
        paymentMethod: "Card",
        items: [{ stockId: last.size.stockId, quantity: 1 }],
      }),
    }),
    json("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "pos-verify@example.com",
        phone: "03000000",
        location: "POS verify",
        paymentMethod: "Cash on Delivery",
        items: [
          {
            id: websiteProduct?.id,
            title: last.product.title,
            size: last.size.size,
            quantity: 1,
            price: last.product.price,
          },
        ],
      }),
    }),
  ]);
  console.log("race pos", posRace.status, posRace.body.error ?? posRace.body.sale?.orderId);
  console.log("race online", onlineRace.status, onlineRace.body.error ?? onlineRace.body.order?.orderId);

  if (posRace.body.sale) {
    await json(`/api/pos/sales/${posRace.body.sale.id}/void`, { method: "POST", headers: auth });
  }
  if (onlineRace.body.order?.id) {
    const cancelled = await json(`/api/admin/orders/${onlineRace.body.order.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ status: "Cancelled" }),
    });
    console.log("online cancel", cancelled.status, cancelled.body.order?.status ?? cancelled.body.error);
  }
} else {
  console.log("no last-item size available for race");
}
