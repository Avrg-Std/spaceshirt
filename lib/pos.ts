import "server-only";

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
  addOrderLines,
  createAirtableRecord,
  createCustomerOrder,
  formatOrderLineItems,
  generateOrderId,
  getOrderById,
  getOrderByPosSaleKey,
  getOrders,
  getProducts,
  listAirtableRecords,
  normalizeSizeLabel,
  PRODUCT_SIZE_OPTIONS,
  reserveStockForOrderItems,
  restoreStockForOrderItems,
  updateAirtableRecord,
  updateOrderStatus,
  withSharedStockLock,
  type CustomerOrder,
  type OrderLineItem,
  type PaymentMethodLabel,
  type Product,
} from "@/lib/airtable";

export const POS_PAYMENT_METHODS = ["Cash", "Card", "Whish", "OMT"] as const;
export type PosPaymentMethod = (typeof POS_PAYMENT_METHODS)[number];

const ATTENDANTS_TABLE =
  process.env.AIRTABLE_POS_ATTENDANTS_TABLE_NAME?.trim() || "POS Attendants";
const SIZE_INVENTORY_TABLE =
  process.env.AIRTABLE_SIZE_INVENTORY_TABLE_NAME?.trim() || "Size Inventory";
const PROMO_TABLE =
  process.env.AIRTABLE_POS_PROMO_CODES_TABLE_NAME?.trim() || "POS Promo Codes";
const ORDERS_TABLE =
  process.env.AIRTABLE_ORDERS_TABLE_NAME?.trim() || "Customer Orders";

function money(value: number): number {
  return Math.round(value * 100) / 100;
}
const SESSION_SECONDS = 60 * 60 * 12;

export type PosAttendant = {
  id: string;
  posId: number;
  name: string;
  outlet: string;
  active: boolean;
};

type PosAttendantRecord = PosAttendant & { pinHash: string };

export type PosSize = {
  stockId: number;
  size: string;
  quantity: number;
  barcode: string;
};

export type PosProduct = {
  id: number;
  title: string;
  price: number;
  category: string;
  collection: string;
  image: string;
  stock: number;
  sizes: PosSize[];
};

export type PosSale = {
  id: number;
  orderId: string;
  status: string;
  paymentMethod: string;
  subtotal: number;
  total: number;
  outlet: string;
  attendantId: number | null;
  saleKey: string;
  orderDate: string | null;
  customerName: string;
  email: string;
  phone: string;
  notes: string;
  discount: number;
  promoCode: string;
  exchangeOf: string;
  cashReceived: number | null;
  change: number | null;
  items: PosSaleItem[];
  exchangedItems: PosSaleItem[];
};

export type PosSaleItem = {
  productId: number | null;
  stockId: number | null;
  title: string;
  size: string;
  quantity: number;
  price: number;
  exchangeable: number;
};

function hashId(value: string): number {
  const digest = createHash("sha256").update(value).digest();
  const id = digest.readUInt32BE(0) & 0x7fffffff;
  return id === 0 ? 1 : id;
}

/** Deterministic Airtable record ID to POS integer ID mapping. */
class PosIdMap {
  private forward = new Map<string, number>();
  private reverse = new Map<number, string>();

  constructor(recordIds: string[]) {
    for (const recordId of Array.from(new Set(recordIds)).sort()) {
      let id = hashId(recordId);
      while (this.reverse.has(id)) id = id === 0x7fffffff ? 1 : id + 1;
      this.forward.set(recordId, id);
      this.reverse.set(id, recordId);
    }
  }

  toPos(recordId: string): number {
    const id = this.forward.get(recordId);
    if (id === undefined) throw new Error("Unknown POS record");
    return id;
  }

  ensure(recordId: string): number {
    const existing = this.forward.get(recordId);
    if (existing !== undefined) return existing;
    let id = hashId(recordId);
    while (this.reverse.has(id)) id = id === 0x7fffffff ? 1 : id + 1;
    this.forward.set(recordId, id);
    this.reverse.set(id, recordId);
    return id;
  }

  toRecord(id: number): string | null {
    return this.reverse.get(id) ?? null;
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function linkedIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(pin, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPin(pin: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(pin, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function isValidPin(pin: string): boolean {
  return /^\d{4,8}$/.test(pin);
}

function sessionSecret(): string {
  const secret = process.env.ADMIN_SESSION_SECRET?.trim();
  if (!secret || secret.length < 16) {
    throw new Error("Missing or invalid ADMIN_SESSION_SECRET (min 16 characters)");
  }
  return secret;
}

function sign(payload: string): string {
  return createHash("sha256").update(`${sessionSecret()}:${payload}`).digest("base64url");
}

export function createPosSession(attendantId: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: attendantId,
      exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    })
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function readPosSession(token: string | null): string | null {
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
      exp?: number;
    };
    if (!data.sub || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data.sub;
  } catch {
    return null;
  }
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null;
}

async function listAttendantRecords(): Promise<PosAttendantRecord[]> {
  const records = await listAirtableRecords(ATTENDANTS_TABLE);
  const ids = new PosIdMap(records.map((record) => record.id));
  return records.map((record) => ({
    id: record.id,
    posId: ids.toPos(record.id),
    name: text(record.fields.Name) || "Attendant",
    outlet: text(record.fields.Outlet) || "Outlet",
    active: record.fields.Active === true,
    pinHash: text(record.fields["PIN Hash"]),
  }));
}

function publicAttendant(attendant: PosAttendantRecord): PosAttendant {
  return {
    id: attendant.id,
    posId: attendant.posId,
    name: attendant.name,
    outlet: attendant.outlet,
    active: attendant.active,
  };
}

export async function listPosAttendants(activeOnly = true): Promise<PosAttendant[]> {
  const attendants = await listAttendantRecords();
  return attendants
    .filter((attendant) => !activeOnly || attendant.active)
    .map(publicAttendant)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loginPosAttendant(
  attendantPosId: number,
  pin: string
): Promise<{ token: string; attendant: PosAttendant } | null> {
  const attendants = await listAttendantRecords();
  const attendant = attendants.find((item) => item.posId === attendantPosId && item.active);
  if (!attendant || !isValidPin(pin) || !verifyPin(pin, attendant.pinHash)) return null;
  return { token: createPosSession(attendant.id), attendant: publicAttendant(attendant) };
}

export async function authenticatePos(request: Request): Promise<PosAttendant | null> {
  const attendantId = readPosSession(bearerToken(request));
  if (!attendantId) return null;
  const attendants = await listAttendantRecords();
  const attendant = attendants.find((item) => item.id === attendantId && item.active);
  return attendant ? publicAttendant(attendant) : null;
}

export async function savePosAttendant(input: {
  id?: string;
  name: string;
  outlet: string;
  pin?: string;
  active: boolean;
}): Promise<PosAttendant> {
  const fields: Record<string, unknown> = {
    Name: input.name,
    Outlet: input.outlet,
    Active: input.active,
  };
  if (input.pin) {
    if (!isValidPin(input.pin)) throw new Error("PIN must be 4 to 8 digits");
    fields["PIN Hash"] = hashPin(input.pin);
  }
  if (input.id) {
    await updateAirtableRecord(ATTENDANTS_TABLE, input.id, fields);
  } else {
    if (!input.pin) throw new Error("PIN is required for a new attendant");
    await createAirtableRecord(ATTENDANTS_TABLE, fields);
  }
  const attendants = await listAttendantRecords();
  const saved = input.id
    ? attendants.find((item) => item.id === input.id)
    : attendants.find((item) => item.name === input.name && item.outlet === input.outlet);
  if (!saved) throw new Error("Attendant was not saved");
  return publicAttendant(saved);
}

type CatalogSnapshot = {
  products: PosProduct[];
  productIds: PosIdMap;
  stockIds: PosIdMap;
  stockLookup: Map<number, { product: Product; size: string; quantity: number; barcode: string }>;
};

async function loadCatalog(): Promise<CatalogSnapshot> {
  const [products, inventory] = await Promise.all([
    getProducts(),
    listAirtableRecords(SIZE_INVENTORY_TABLE),
  ]);

  const barcodes = new Map<string, string>();
  const stockKeys: string[] = [];
  for (const row of inventory) {
    const productId = linkedIds(row.fields.Product)[0];
    const size = normalizeSizeLabel(text(row.fields.Size));
    if (!productId || !size) continue;
    const key = `${productId}|${size}`;
    stockKeys.push(key);
    const barcode = text(row.fields.Barcode);
    if (barcode) barcodes.set(key, barcode);
  }

  const productIds = new PosIdMap(products.map((product) => product.id));
  const stockIds = new PosIdMap(stockKeys);
  // Sold-out sizes without a barcode lose their inventory row. Keep their POS
  // stock IDs so an earlier sale can still be exchanged.
  for (const product of products) {
    for (const size of PRODUCT_SIZE_OPTIONS) {
      stockIds.ensure(`${product.id}|${size}`);
    }
  }
  const stockLookup: CatalogSnapshot["stockLookup"] = new Map();

  const posProducts: PosProduct[] = products.map((product) => {
    const sizes: PosSize[] = [];
    for (const [size, quantity] of Object.entries(product.sizeStock)) {
      const key = `${product.id}|${size}`;
      if (!stockKeys.includes(key)) continue;
      const stockId = stockIds.toPos(key);
      const barcode = barcodes.get(key) ?? "";
      sizes.push({ stockId, size, quantity: quantity ?? 0, barcode });
      stockLookup.set(stockId, { product, size, quantity: quantity ?? 0, barcode });
    }
    return {
      id: productIds.toPos(product.id),
      title: product.title,
      price: product.price,
      category: product.category,
      collection: product.collection ?? "",
      image: product.image,
      stock: product.stock ?? 0,
      sizes,
    };
  });

  return { products: posProducts, productIds, stockIds, stockLookup };
}

export async function getPosCatalog(): Promise<PosProduct[]> {
  const catalog = await loadCatalog();
  return catalog.products.sort((a, b) => a.title.localeCompare(b.title));
}

function toPosItem(item: OrderLineItem, catalog: CatalogSnapshot, exchangeable = item.quantity): PosSaleItem {
  const productId = item.productId ?? null;
  const key = productId ? `${productId}|${normalizeSizeLabel(item.size)}` : "";
  return {
    productId: productId ? safeLookup(catalog.productIds, productId) : null,
    stockId: key ? catalog.stockIds.ensure(key) : null,
    title: item.title,
    size: item.size,
    quantity: item.quantity,
    price: item.price,
    exchangeable,
  };
}

function lineKey(item: OrderLineItem): string {
  return `${item.productId ?? item.title}|${normalizeSizeLabel(item.size)}`;
}

function remainingExchangeable(order: CustomerOrder, item: OrderLineItem): number {
  if (order.status === "Cancelled") return 0;
  const exchanged = order.exchangedItems
    .filter((line) => lineKey(line) === lineKey(item))
    .reduce((sum, line) => sum + line.quantity, 0);
  return Math.max(0, item.quantity - exchanged);
}

function toPosSale(order: CustomerOrder, catalog: CatalogSnapshot): PosSale {
  const cashReceived = order.cashReceived;
  return {
    id: hashId(order.id),
    orderId: order.orderId,
    status: order.status,
    paymentMethod: order.paymentMethod,
    subtotal: order.subtotal,
    total: order.total,
    outlet: order.outlet,
    attendantId: order.attendantId ? hashId(order.attendantId) : null,
    saleKey: order.posSaleKey,
    orderDate: order.orderDate,
    customerName: order.customerName,
    email: order.email,
    phone: order.phone,
    notes: order.notes,
    discount: order.discount,
    promoCode: order.promoCode,
    exchangeOf: order.exchangeOf,
    cashReceived,
    change:
      cashReceived !== null && order.total > 0 ? money(Math.max(0, cashReceived - order.total)) : null,
    items: order.items.map((item) =>
      toPosItem(item, catalog, order.exchangeOf ? 0 : remainingExchangeable(order, item))
    ),
    exchangedItems: order.exchangedItems.map((item) => toPosItem(item, catalog, 0)),
  };
}

function safeLookup(map: PosIdMap, key: string): number | null {
  try {
    return map.toPos(key);
  } catch {
    return null;
  }
}

export async function listPosSales(options: { today?: boolean } = {}): Promise<PosSale[]> {
  const [orders, catalog] = await Promise.all([getOrders(), loadCatalog()]);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return orders
    .filter((order) => order.channel === "Outlet POS")
    .filter((order) => {
      if (!options.today) return true;
      return order.orderDate ? new Date(order.orderDate) >= start : false;
    })
    .map((order) => toPosSale(order, catalog));
}

export type PosPromo = {
  id: string;
  code: string;
  type: "Percent" | "Amount";
  value: number;
  active: boolean;
  expires: string | null;
};

export type PosDiscountInput = {
  promoCode?: string;
  type?: "Percent" | "Amount";
  value?: number;
};

export type PosCustomerInput = {
  name?: string;
  phone?: string;
  email?: string;
};

export type PosSaleInput = {
  saleKey: string;
  paymentMethod: PosPaymentMethod;
  items: Array<{ stockId: number; quantity: number }>;
  discount?: PosDiscountInput;
  customer?: PosCustomerInput;
  notes?: string;
  cashReceived?: number;
};

function promoFromRecord(record: { id: string; fields: Record<string, unknown> }): PosPromo {
  return {
    id: record.id,
    code: text(record.fields.Code).toUpperCase(),
    type: text(record.fields.Type) === "Amount" ? "Amount" : "Percent",
    value: Number(record.fields.Value) || 0,
    active: record.fields.Active === true,
    expires: text(record.fields.Expires) || null,
  };
}

function promoIsUsable(promo: PosPromo): boolean {
  if (!promo.active || promo.value <= 0) return false;
  if (!promo.expires) return true;
  const end = Date.parse(`${promo.expires}T23:59:59`);
  return !Number.isFinite(end) || end >= Date.now();
}

export async function listPosPromos(activeOnly = false): Promise<PosPromo[]> {
  const records = await listAirtableRecords(PROMO_TABLE);
  return records
    .map(promoFromRecord)
    .filter((promo) => promo.code && (!activeOnly || promoIsUsable(promo)))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export async function savePosPromo(input: {
  id?: string;
  code: string;
  type: "Percent" | "Amount";
  value: number;
  active: boolean;
  expires?: string | null;
}): Promise<PosPromo> {
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,24}$/.test(code)) {
    throw new Error("Promo code must be 2 to 24 letters or numbers");
  }
  if (!Number.isFinite(input.value) || input.value <= 0) {
    throw new Error("Promo value must be greater than 0");
  }
  if (input.type === "Percent" && input.value > 100) {
    throw new Error("A percent promo cannot be more than 100");
  }
  const existing = (await listPosPromos(false)).find((promo) => promo.code === code);
  if (existing && existing.id !== input.id) {
    throw new Error("That promo code already exists");
  }
  const fields: Record<string, unknown> = {
    Code: code,
    Type: input.type,
    Value: input.value,
    Active: input.active,
    Expires: input.expires || null,
  };
  const record = input.id
    ? await updateAirtableRecord(PROMO_TABLE, input.id, fields)
    : await createAirtableRecord(PROMO_TABLE, fields);
  return promoFromRecord(record);
}

export async function lookupPosPromo(code: string): Promise<PosPromo | null> {
  const wanted = code.trim().toUpperCase();
  if (!wanted) return null;
  const promo = (await listPosPromos(true)).find((item) => item.code === wanted);
  return promo ?? null;
}

async function resolveDiscount(
  subtotal: number,
  discount?: PosDiscountInput
): Promise<{ amount: number; promoCode: string }> {
  if (!discount) return { amount: 0, promoCode: "" };
  const promoCode = (discount.promoCode ?? "").trim().toUpperCase();
  let type = discount.type;
  let value = Number(discount.value ?? 0);
  if (promoCode) {
    const promo = await lookupPosPromo(promoCode);
    if (!promo) throw new Error("That promo code is not active");
    type = promo.type;
    value = promo.value;
  }
  if (!type || !Number.isFinite(value) || value <= 0) return { amount: 0, promoCode: "" };
  if (type === "Percent") {
    if (value > 100) throw new Error("A percent discount cannot be more than 100");
    return { amount: money(subtotal * (value / 100)), promoCode };
  }
  if (value > subtotal) throw new Error("The discount cannot be more than the subtotal");
  return { amount: money(value), promoCode };
}

function cleanCustomer(customer?: PosCustomerInput) {
  const name = (customer?.name ?? "").trim().slice(0, 80);
  const phone = (customer?.phone ?? "").trim().slice(0, 30);
  const email = (customer?.email ?? "").trim().slice(0, 120);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid customer email");
  }
  return { name, phone, email };
}

function resolveCash(paymentMethod: string, total: number, cashReceived?: number): number | undefined {
  if (paymentMethod !== "Cash" || total <= 0 || cashReceived === undefined) return undefined;
  if (!Number.isFinite(cashReceived) || cashReceived + 0.001 < total) {
    throw new Error("Cash received is less than the total");
  }
  return money(cashReceived);
}

export async function searchPosCustomers(query: string) {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];
  const orders = await getOrders();
  const customers = new Map<string, { name: string; phone: string; email: string; orderCount: number }>();
  for (const order of orders) {
    const name = order.customerName;
    const phone = order.phone;
    const email = order.email;
    if (!name && !phone && !email) continue;
    const haystack = `${name} ${phone} ${email}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    const key = (email || phone || name).toLowerCase();
    const current = customers.get(key);
    if (current) {
      current.orderCount += 1;
      if (!current.name && name) current.name = name;
      if (!current.phone && phone) current.phone = phone;
      if (!current.email && email) current.email = email;
    } else {
      customers.set(key, { name, phone, email, orderCount: 1 });
    }
  }
  return Array.from(customers.values()).slice(0, 20);
}

export async function createPosSale(
  attendant: PosAttendant,
  input: PosSaleInput
): Promise<{ sale: PosSale; duplicate: boolean }> {
  return withSharedStockLock(async () => {
    const catalog = await loadCatalog();
    const existing = await getOrderByPosSaleKey(input.saleKey);
    if (existing) {
      return { sale: toPosSale(existing, catalog), duplicate: true };
    }

    const merged = new Map<number, number>();
    for (const item of input.items) {
      merged.set(item.stockId, (merged.get(item.stockId) ?? 0) + item.quantity);
    }

    const lines = Array.from(merged.entries()).map(([stockId, quantity]) => {
      const line = catalog.stockLookup.get(stockId);
      if (!line) throw new Error("One of the items is no longer available");
      if (line.quantity < quantity) {
        throw new Error(
          `Not enough stock for ${line.product.title} (${line.size}). Available: ${line.quantity}, requested: ${quantity}`
        );
      }
      return {
        id: line.product.id,
        title: line.product.title,
        size: line.size,
        quantity,
        price: line.product.price,
      };
    });

    const subtotal = money(lines.reduce((sum, line) => sum + line.price * line.quantity, 0));
    const discount = await resolveDiscount(subtotal, input.discount);
    const total = money(subtotal - discount.amount);
    const customer = cleanCustomer(input.customer);
    const cashReceived = resolveCash(input.paymentMethod, total, input.cashReceived);
    const notes = (input.notes ?? "").trim().slice(0, 500);

    const orderId = generateOrderId();
    await reserveStockForOrderItems(lines, {
      reason: "Outlet sale",
      orderReference: orderId,
      attendantId: attendant.id,
    });

    try {
      const order = await createCustomerOrder({
        orderId,
        email: customer.email,
        phone: customer.phone,
        location: attendant.outlet,
        paymentMethod: input.paymentMethod as PaymentMethodLabel,
        subtotal,
        shipping: 0,
        total,
        status: "Completed",
        channel: "Outlet POS",
        attendantId: attendant.id,
        outlet: attendant.outlet,
        posSaleKey: input.saleKey,
        customerName: customer.name,
        notes,
        discount: discount.amount,
        promoCode: discount.promoCode,
        cashReceived,
        items: lines,
      });
      return { sale: toPosSale(order, await loadCatalog()), duplicate: false };
    } catch (error) {
      await restoreStockForOrderItems(
        lines.map((line) => ({
          productId: line.id,
          title: line.title,
          size: line.size,
          quantity: line.quantity,
          price: line.price,
        })),
        [],
        { reason: "Adjustment", orderReference: orderId, attendantId: attendant.id }
      );
      throw error;
    }
  });
}

export type PosExchangeInput = {
  saleKey: string;
  paymentMethod: PosPaymentMethod;
  returned: { stockId: number; quantity: number };
  replacement: { stockId: number; quantity: number };
  notes?: string;
  cashReceived?: number;
};

export async function exchangePosSale(
  attendant: PosAttendant,
  saleId: number,
  input: PosExchangeInput
): Promise<{ sale: PosSale; original: PosSale; duplicate: boolean }> {
  return withSharedStockLock(async () => {
    const catalog = await loadCatalog();
    const orders = await getOrders();
    const existing = await getOrderByPosSaleKey(input.saleKey);
    const original = orders.find(
      (order) =>
        order.channel === "Outlet POS" &&
        (hashId(order.id) === saleId || order.orderId === String(saleId))
    );
    if (!original) throw new Error("Sale not found");
    if (existing) {
      return {
        sale: toPosSale(existing, catalog),
        original: toPosSale(original, catalog),
        duplicate: true,
      };
    }
    if (original.status === "Cancelled") throw new Error("A voided sale cannot be exchanged");
    if (original.exchangeOf) throw new Error("Exchange the original sale instead of another exchange");
    if (input.returned.stockId === input.replacement.stockId) {
      throw new Error("Choose a different item or size for the exchange");
    }

    const originalItem = original.items.find((item) => {
      const productId = item.productId;
      if (!productId) return false;
      const key = `${productId}|${normalizeSizeLabel(item.size)}`;
      return catalog.stockIds.ensure(key) === input.returned.stockId;
    });
    if (!originalItem?.productId) throw new Error("That item is not on this sale");
    const available = remainingExchangeable(original, originalItem);
    if (input.returned.quantity > available) {
      throw new Error(`Only ${available} of ${originalItem.title} (${originalItem.size}) can still be exchanged`);
    }

    const replacement = catalog.stockLookup.get(input.replacement.stockId);
    if (!replacement) throw new Error("The replacement item is no longer available");
    if (replacement.quantity < input.replacement.quantity) {
      throw new Error(
        `Not enough stock for ${replacement.product.title} (${replacement.size}). Available: ${replacement.quantity}, requested: ${input.replacement.quantity}`
      );
    }

    const creditRatio = original.subtotal > 0 ? original.total / original.subtotal : 1;
    const returned: OrderLineItem = {
      productId: originalItem.productId,
      title: originalItem.title,
      size: originalItem.size,
      quantity: input.returned.quantity,
      price: money(originalItem.price * creditRatio),
    };
    const replacementLine = {
      id: replacement.product.id,
      title: replacement.product.title,
      size: replacement.size,
      quantity: input.replacement.quantity,
      price: replacement.product.price,
    };
    const credit = money(returned.price * returned.quantity);
    const replacementTotal = money(replacementLine.price * replacementLine.quantity);
    const difference = money(replacementTotal - credit);
    const cashReceived = resolveCash(input.paymentMethod, difference, input.cashReceived);
    const orderId = generateOrderId();
    const context = {
      orderReference: orderId,
      attendantId: attendant.id,
    };

    await reserveStockForOrderItems([replacementLine], { ...context, reason: "Outlet sale" as const });
    try {
      await restoreStockForOrderItems([returned], [], { ...context, reason: "Return" });
    } catch (error) {
      await restoreStockForOrderItems(
        [{ ...replacementLine, productId: replacementLine.id }],
        [],
        { ...context, reason: "Adjustment" }
      ).catch(() => undefined);
      throw error;
    }

    try {
      const exchange = await createCustomerOrder({
        orderId,
        email: original.email,
        phone: original.phone,
        location: attendant.outlet,
        paymentMethod: input.paymentMethod as PaymentMethodLabel,
        subtotal: replacementTotal,
        shipping: 0,
        total: difference,
        status: "Completed",
        channel: "Outlet POS",
        attendantId: attendant.id,
        outlet: attendant.outlet,
        posSaleKey: input.saleKey,
        customerName: original.customerName,
        notes: (input.notes ?? "").trim().slice(0, 500) || `Exchange for ${original.orderId}`,
        discount: credit,
        exchangeOf: original.orderId,
        exchangedItems: [returned],
        cashReceived,
        items: [replacementLine],
      });
      const updatedOriginal = addOrderLines(original.exchangedItems, [returned]);
      await updateAirtableRecord(ORDERS_TABLE, original.id, {
        "Exchanged Items": formatOrderLineItems(updatedOriginal),
      });
      const refreshed = (await getOrderById(original.id)) ?? original;
      const latestCatalog = await loadCatalog();
      return {
        sale: toPosSale(exchange, latestCatalog),
        original: toPosSale(refreshed, latestCatalog),
        duplicate: false,
      };
    } catch (error) {
      await restoreStockForOrderItems(
        [{ ...replacementLine, productId: replacementLine.id }],
        [],
        { ...context, reason: "Adjustment" }
      ).catch(() => undefined);
      await reserveStockForOrderItems(
        [{ id: returned.productId as string, size: returned.size, quantity: returned.quantity, title: returned.title }],
        { ...context, reason: "Outlet sale" }
      ).catch(() => undefined);
      throw error;
    }
  });
}

export type PosPickup = {
  id: number;
  orderId: string;
  status: string;
  customerName: string;
  phone: string;
  email: string;
  paymentMethod: string;
  total: number;
  orderDate: string | null;
  items: PosSaleItem[];
};

function toPickup(order: CustomerOrder, catalog: CatalogSnapshot): PosPickup {
  return {
    id: hashId(order.id),
    orderId: order.orderId,
    status: order.status,
    customerName: order.customerName,
    phone: order.phone,
    email: order.email,
    paymentMethod: order.paymentMethod,
    total: order.total,
    orderDate: order.orderDate,
    items: order.items.map((item) => toPosItem(item, catalog, 0)),
  };
}

const PICKUP_OPEN = new Set(["Pending", "Awaiting Payment", "Confirmed", "Shipped"]);

export async function searchPosPickups(query: string): Promise<PosPickup[]> {
  const needle = query.trim().toLowerCase();
  const [orders, catalog] = await Promise.all([getOrders(), loadCatalog()]);
  return orders
    .filter((order) => order.channel !== "Outlet POS" && PICKUP_OPEN.has(order.status))
    .filter((order) => {
      if (!needle) return true;
      return `${order.orderId} ${order.customerName} ${order.phone} ${order.email}`
        .toLowerCase()
        .includes(needle);
    })
    .slice(0, 30)
    .map((order) => toPickup(order, catalog));
}

export async function markPosPickup(pickupId: number, attendant: PosAttendant): Promise<PosPickup> {
  const orders = await getOrders();
  const order = orders.find(
    (item) =>
      item.channel !== "Outlet POS" &&
      (hashId(item.id) === pickupId || item.orderId === String(pickupId))
  );
  if (!order) throw new Error("Online order not found");
  if (order.status === "Cancelled") throw new Error("A cancelled order cannot be picked up");
  if (!PICKUP_OPEN.has(order.status)) {
    return toPickup(order, await loadCatalog());
  }
  const note = order.notes
    ? `${order.notes}\nPicked up at ${attendant.outlet} by ${attendant.name}`
    : `Picked up at ${attendant.outlet} by ${attendant.name}`;
  await updateAirtableRecord(ORDERS_TABLE, order.id, {
    Status: "Delivered",
    Notes: note,
  });
  const updated = (await getOrderById(order.id)) ?? { ...order, status: "Delivered", notes: note };
  return toPickup(updated, await loadCatalog());
}

export type PosDailySummary = {
  date: string;
  saleCount: number;
  exchangeCount: number;
  voidCount: number;
  gross: number;
  discounts: number;
  net: number;
  byPayment: Array<{ paymentMethod: string; count: number; total: number }>;
};

export async function getPosDailySummary(): Promise<PosDailySummary> {
  const sales = await listPosSales({ today: true });
  const active = sales.filter((sale) => sale.status !== "Cancelled");
  const byPayment = POS_PAYMENT_METHODS.map((paymentMethod) => {
    const matching = active.filter((sale) => sale.paymentMethod === paymentMethod);
    return {
      paymentMethod,
      count: matching.length,
      total: money(matching.reduce((sum, sale) => sum + sale.total, 0)),
    };
  });
  return {
    date: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(new Date().getDate()).padStart(2, "0")}`,
    saleCount: active.filter((sale) => !sale.exchangeOf).length,
    exchangeCount: active.filter((sale) => sale.exchangeOf).length,
    voidCount: sales.filter((sale) => sale.status === "Cancelled").length,
    gross: money(active.reduce((sum, sale) => sum + (sale.exchangeOf ? 0 : sale.subtotal), 0)),
    discounts: money(active.reduce((sum, sale) => sum + (sale.exchangeOf ? 0 : sale.discount), 0)),
    net: money(active.reduce((sum, sale) => sum + sale.total, 0)),
    byPayment,
  };
}

export async function voidPosSale(saleId: number): Promise<PosSale> {
  return withSharedStockLock(async () => {
    const orders = (await getOrders()).filter((order) => order.channel === "Outlet POS");
    const order = orders.find((item) => hashId(item.id) === saleId || item.orderId === String(saleId));
    if (!order) throw new Error("Sale not found");
    if (order.status === "Cancelled") {
      return toPosSale(order, await loadCatalog());
    }
    const cancelled = await updateOrderStatus(order.id, "Cancelled");
    const latest = cancelled ?? (await getOrderById(order.id));
    if (!latest) throw new Error("Sale not found");
    return toPosSale(latest, await loadCatalog());
  });
}
