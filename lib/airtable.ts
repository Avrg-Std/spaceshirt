import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  DEFAULT_PRODUCT_TYPES,
  normalizeCategory,
  normalizeCollection,
  normalizeProductTypeGender,
  normalizeSizeLabel,
  PRODUCT_COLLECTIONS,
  PRODUCT_SIZE_OPTIONS,
  PRODUCT_TYPE_GENDERS,
  sanitizeSizeStock,
  sizesFromStock,
  sumSizeStock,
  type ProductCollection,
  type ProductSize,
  type ProductTypeGender,
  type SizeStockMap,
} from "@/lib/product-sizes";

export {
  DEFAULT_PRODUCT_CATEGORIES,
  DEFAULT_PRODUCT_TYPES,
  normalizeCategory,
  normalizeCollection,
  normalizeProductType,
  normalizeProductTypeGender,
  normalizeSizeLabel,
  PRODUCT_COLLECTIONS,
  PRODUCT_SIZE_OPTIONS,
  PRODUCT_TYPE_GENDERS,
  sanitizeSizeStock,
  sizesFromStock,
  sumSizeStock,
  type ProductCollection,
  type ProductSize,
  type ProductTypeGender,
  type SizeStockMap,
} from "@/lib/product-sizes";

const AIRTABLE_API_BASE = "https://api.airtable.com/v0";
const IMAGE_PATH_PATTERN = /\.(avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i;
const TRUSTED_IMAGE_HOSTS = new Set([
  "dl.airtable.com",
  "v5.airtableusercontent.com",
  "v6.airtableusercontent.com",
  "res.cloudinary.com",
]);

type AirtableAttachment = {
  url?: string;
};

type AirtableRecord = {
  id: string;
  fields: Record<string, unknown>;
};

type AirtableListResponse = {
  records: AirtableRecord[];
  offset?: string;
};

export type Product = {
  id: string;
  title: string;
  price: number;
  description: string;
  category: string;
  /** Product type (Airtable Collection field). */
  collection: ProductCollection | null;
  image: string;
  stock: number | null;
  sizes: string[];
  sizeStock: SizeStockMap;
  rating: number | null;
  featured: boolean;
  featuredOrder: number | null;
  showOnNewest: boolean;
  newestOrder: number | null;
};

export type ProductInput = {
  title: string;
  price: number;
  description: string;
  category: string;
  collection?: ProductCollection | null;
  image?: string;
  stock?: number | null;
  sizes?: string[];
  sizeStock?: SizeStockMap;
  rating?: number | null;
  featured?: boolean;
  featuredOrder?: number | null;
  showOnNewest?: boolean;
  newestOrder?: number | null;
};

export type ProductType = {
  id: string;
  name: string;
  gender: ProductTypeGender;
  sortOrder: number;
  active: boolean;
};

export type ProductTypeInput = {
  name: string;
  gender: ProductTypeGender;
  sortOrder?: number;
  active?: boolean;
};

export type OrderStatus =
  | "Pending"
  | "Awaiting Payment"
  | "Confirmed"
  | "Shipped"
  | "Delivered"
  | "Completed"
  | "Cancelled";

export type OrderChannel = "Online" | "Outlet POS";

export type StockMovementReason =
  | "Online sale"
  | "Outlet sale"
  | "Return"
  | "Adjustment";

export type StockMovementContext = {
  reason: StockMovementReason;
  orderReference?: string;
  attendantId?: string;
};

export type OrderLineItem = {
  productId?: string;
  title: string;
  size: string;
  quantity: number;
  price: number;
};

type SizeInventoryRow = {
  id: string;
  productId: string;
  size: string;
  quantity: number;
  barcode: string;
};

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.-]/g, "");
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) return item.trim();
    }
  }
  return null;
}

function firstAttachmentUrl(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (item && typeof item === "object") {
      const url = (item as AirtableAttachment).url;
      if (typeof url === "string" && url.trim() && isAllowedImageValue(url)) return url;
    }
  }
  return null;
}

function isAllowedImageValue(value: string): boolean {
  const candidate = value.trim();
  if (!candidate) return false;
  if (candidate.startsWith("/")) return true;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

    if (IMAGE_PATH_PATTERN.test(parsed.pathname)) return true;
    if (TRUSTED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return true;

    return false;
  } catch {
    return false;
  }
}

function imageFromField(value: unknown): string | null {
  const attachmentUrl = firstAttachmentUrl(value);
  if (attachmentUrl) return attachmentUrl;

  if (typeof value === "string" && isAllowedImageValue(value)) {
    return value.trim();
  }

  return null;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[,\s/]+/)
      .map((part) => part.trim())
      .filter(Boolean);
  }

  return [];
}

function toBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "yes" || normalized === "1";
  }
  return false;
}

function getProductsTablePath(): string {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName = requiredEnv("AIRTABLE_TABLE_NAME");
  return `${baseId}/${encodeURIComponent(tableName)}`;
}

function getSizeInventoryTablePath(): string {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName =
    process.env.AIRTABLE_SIZE_INVENTORY_TABLE_NAME?.trim() || "Size Inventory";
  return `${baseId}/${encodeURIComponent(tableName)}`;
}

function getField(record: AirtableRecord, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record.fields) return record.fields[key];
  }
  return undefined;
}

function mapRecordToProduct(record: AirtableRecord): Product {
  const title =
    firstString(getField(record, ["Product Name", "Product", "Name", "Title"])) ??
    "Untitled Product";
  const price = toNumber(getField(record, ["Price", "Unit Price"])) ?? 0;
  const description =
    firstString(getField(record, ["Description", "Details", "Summary"])) ??
    "No description available.";
  const category = normalizeCategory(
    firstString(getField(record, ["Category", "Type"])) ?? "Uncategorized"
  );
  const collection = normalizeCollection(
    firstString(getField(record, ["Collection"])) ?? ""
  );
  const image =
    imageFromField(
      getField(record, ["Images", "Image 1", "Image 2", "images", "Image", "Photo"])
    ) ?? "/images/image 1.jpeg";
  const stock = toNumber(getField(record, ["Stock", "Quantity", "Inventory"]));
  const rating = toNumber(getField(record, ["Rating"]));

  const sizeField = getField(record, ["Size", "Sizes"]);
  const sizes = stringArray(sizeField).map((size) => size.toUpperCase());

  return {
    id: record.id,
    title,
    price,
    description,
    category,
    collection,
    image,
    stock,
    sizes: sizes.length ? sizes : ["S", "M", "L", "XL"],
    sizeStock: {},
    rating,
    featured: toBoolean(getField(record, ["Featured"])),
    featuredOrder: toNumber(getField(record, ["Featured Order"])),
    showOnNewest: toBoolean(getField(record, ["Show on Newest"])),
    newestOrder: toNumber(getField(record, ["Newest Order"])),
  };
}

async function fetchAirtable(path: string): Promise<AirtableListResponse> {
  const token = requiredEnv("AIRTABLE_TOKEN");

  const response = await fetch(`${AIRTABLE_API_BASE}/${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: "no-store",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Airtable request failed (${response.status}): ${body}`);
  }

  return (await response.json()) as AirtableListResponse;
}

async function deleteAirtableRecord(path: string, recordId: string): Promise<void> {
  const token = requiredEnv("AIRTABLE_TOKEN");
  const query = new URLSearchParams();
  query.set("records[]", recordId);

  const response = await fetch(`${AIRTABLE_API_BASE}/${path}?${query.toString()}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: "no-store",
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Airtable request failed (${response.status}): ${errorBody}`);
  }
}

async function fetchAirtableRecord(path: string): Promise<AirtableRecord | null> {
  const token = requiredEnv("AIRTABLE_TOKEN");

  const response = await fetch(`${AIRTABLE_API_BASE}/${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: "no-store",
  });

  if (response.status === 404) return null;

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Airtable request failed (${response.status}): ${body}`);
  }

  return (await response.json()) as AirtableRecord;
}

function productInputToFields(
  input: ProductInput,
  options?: { includeCuration?: boolean }
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    "Product Name": input.title,
    Price: input.price,
    Description: input.description,
    Category: input.category,
  };

  if (input.collection !== undefined) {
    fields.Collection = input.collection;
  }

  if (input.stock !== undefined) {
    fields.Stock = input.stock;
  }

  if (input.sizes !== undefined) {
    // Airtable "Sizes" is a multipleSelects field — write an array of choice names.
    fields.Sizes = input.sizes;
  }

  if (input.rating !== undefined && input.rating !== null) {
    fields.Rating = input.rating;
  }

  // Airtable "Images" is singleLineText (URL), not an attachment field.
  if (input.image !== undefined) {
    fields.Images = input.image.trim();
  }

  if (options?.includeCuration) {
    if (input.featured !== undefined) {
      fields.Featured = input.featured;
    }

    if (input.featuredOrder !== undefined) {
      fields["Featured Order"] = input.featuredOrder;
    }

    if (input.showOnNewest !== undefined) {
      fields["Show on Newest"] = input.showOnNewest;
    }

    if (input.newestOrder !== undefined) {
      fields["Newest Order"] = input.newestOrder;
    }
  }

  return fields;
}

async function mutateAirtable(
  path: string,
  method: "POST" | "PATCH",
  body: unknown
): Promise<AirtableListResponse> {
  const token = requiredEnv("AIRTABLE_TOKEN");

  const response = await fetch(`${AIRTABLE_API_BASE}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Airtable request failed (${response.status}): ${errorBody}`);
  }

  return (await response.json()) as AirtableListResponse;
}

export type PaymentMethodLabel =
  | "Cash on Delivery"
  | "OMT"
  | "Whish"
  | "Cash"
  | "Card";

export type CreateCustomerOrderInput = {
  email: string;
  phone: string;
  location: string;
  paymentMethod: PaymentMethodLabel;
  subtotal: number;
  shipping: number;
  total: number;
  status?: string;
  whishExternalId?: string;
  channel?: OrderChannel;
  attendantId?: string;
  outlet?: string;
  posSaleKey?: string;
  orderId?: string;
  customerName?: string;
  notes?: string;
  discount?: number;
  promoCode?: string;
  exchangeOf?: string;
  exchangedItems?: OrderLineItem[];
  cashReceived?: number;
  items: Array<{
    id: string;
    title: string;
    size: string;
    quantity: number;
    price: number;
  }>;
};

export type CustomerOrder = {
  id: string;
  orderId: string;
  email: string;
  phone: string;
  location: string;
  paymentMethod: PaymentMethodLabel;
  status: string;
  subtotal: number;
  shipping: number;
  total: number;
  whishExternalId?: string;
  items: OrderLineItem[];
  itemsText: string;
  orderDate: string | null;
  productIds: string[];
  channel: OrderChannel;
  attendantId: string | null;
  outlet: string;
  posSaleKey: string;
  customerName: string;
  notes: string;
  discount: number;
  promoCode: string;
  exchangeOf: string;
  exchangedItems: OrderLineItem[];
  cashReceived: number | null;
};

export type CustomerSummary = {
  email: string;
  phone: string;
  orderCount: number;
  totalSpent: number;
  lastOrderDate: string | null;
};

function getOrdersTablePath(): string {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName =
    process.env.AIRTABLE_ORDERS_TABLE_NAME?.trim() || "Customer Orders";
  return `${baseId}/${encodeURIComponent(tableName)}`;
}

function parseOrderItems(itemsText: string): OrderLineItem[] {
  if (!itemsText.trim()) return [];

  return itemsText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const withId = line.match(
        /^(rec[A-Za-z0-9]{14})\s\|\s(.*?)\s\|\sSize:\s(.*?)\s\|\sQty:\s(\d+)\s\|\s\$([0-9.]+)$/
      );
      if (withId) {
        return {
          productId: withId[1],
          title: withId[2].trim(),
          size: normalizeSizeLabel(withId[3]),
          quantity: Number(withId[4]),
          price: Number(withId[5]),
        };
      }

      const match = line.match(
        /^(.*?)\s\|\sSize:\s(.*?)\s\|\sQty:\s(\d+)\s\|\s\$([0-9.]+)$/
      );

      if (!match) {
        return {
          title: line,
          size: "-",
          quantity: 1,
          price: 0,
        };
      }

      return {
        title: match[1].trim(),
        size: normalizeSizeLabel(match[2]),
        quantity: Number(match[3]),
        price: Number(match[4]),
      };
    });
}

function mapRecordToCustomerOrder(record: AirtableRecord): CustomerOrder {
  const paymentMethod = firstString(record.fields["Payment Method"]) as
    | PaymentMethodLabel
    | null;
  const itemsText = firstString(record.fields.Items) ?? "";
  const productIds = Array.isArray(record.fields.Products)
    ? record.fields.Products.filter(
        (item): item is string => typeof item === "string" && isAirtableRecordId(item)
      )
    : [];

  return {
    id: record.id,
    orderId: firstString(record.fields["Order ID"]) ?? "",
    email: firstString(record.fields.Email) ?? "",
    phone: firstString(record.fields.Phone) ?? "",
    location: firstString(record.fields.Location) ?? "",
    paymentMethod: paymentMethod ?? "Cash on Delivery",
    status: firstString(record.fields.Status) ?? "Pending",
    subtotal: toNumber(record.fields.Subtotal) ?? 0,
    shipping: toNumber(record.fields.Shipping) ?? 0,
    total: toNumber(record.fields.Total) ?? 0,
    whishExternalId: firstString(record.fields["Whish External ID"]) ?? undefined,
    itemsText,
    items: parseOrderItems(itemsText),
    orderDate: firstString(record.fields["Order Date"]),
    productIds,
    channel:
      firstString(record.fields.Channel) === "Outlet POS" ? "Outlet POS" : "Online",
    attendantId: Array.isArray(record.fields.Attendant)
      ? (record.fields.Attendant as unknown[]).find(
          (item): item is string => typeof item === "string" && isAirtableRecordId(item)
        ) ?? null
      : null,
    outlet: firstString(record.fields.Outlet) ?? "",
    posSaleKey: firstString(record.fields["POS Sale Key"]) ?? "",
    customerName: firstString(record.fields["Customer Name"]) ?? "",
    notes: firstString(record.fields.Notes) ?? "",
    discount: toNumber(record.fields.Discount) ?? 0,
    promoCode: firstString(record.fields["Promo Code"]) ?? "",
    exchangeOf: firstString(record.fields["Exchange Of"]) ?? "",
    exchangedItems: parseOrderItems(firstString(record.fields["Exchanged Items"]) ?? ""),
    cashReceived: toNumber(record.fields["Cash Received"]),
  };
}

export function generateOrderId(): string {
  const now = new Date();
  const datePart = [
    String(now.getFullYear()).slice(-2),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("");
  const randomPart = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `CL-${datePart}-${randomPart}`;
}

function isAirtableRecordId(value: string): boolean {
  return /^rec[A-Za-z0-9]{14}$/.test(value);
}

function formatOrderItems(
  items: CreateCustomerOrderInput["items"]
): string {
  return items
    .map(
      (item) =>
        `${item.id} | ${item.title} | Size: ${normalizeSizeLabel(item.size)} | Qty: ${item.quantity} | $${item.price.toFixed(2)}`
    )
    .join("\n");
}

export async function createCustomerOrder(
  input: CreateCustomerOrderInput
): Promise<CustomerOrder> {
  const orderId = input.orderId ?? generateOrderId();
  const status = input.status ?? "Pending";

  const productRecordIds = Array.from(
    new Set(input.items.map((item) => item.id).filter(isAirtableRecordId))
  );

  const fields: Record<string, unknown> = {
    "Order ID": orderId,
    Email: input.email,
    Phone: input.phone,
    Location: input.location,
    "Payment Method": input.paymentMethod,
    Status: status,
    Subtotal: input.subtotal,
    Shipping: input.shipping,
    Total: input.total,
    Items: formatOrderItems(input.items),
    "Order Date": new Date().toISOString(),
    Channel: input.channel ?? "Online",
  };

  if (input.attendantId && isAirtableRecordId(input.attendantId)) {
    fields.Attendant = [input.attendantId];
  }
  if (input.outlet) {
    fields.Outlet = input.outlet;
  }
  if (input.posSaleKey) {
    fields["POS Sale Key"] = input.posSaleKey;
  }
  if (input.customerName) fields["Customer Name"] = input.customerName;
  if (input.notes) fields.Notes = input.notes;
  if (input.discount) fields.Discount = input.discount;
  if (input.promoCode) fields["Promo Code"] = input.promoCode;
  if (input.exchangeOf) fields["Exchange Of"] = input.exchangeOf;
  if (input.exchangedItems && input.exchangedItems.length > 0) {
    fields["Exchanged Items"] = formatOrderLineItems(input.exchangedItems);
  }
  if (typeof input.cashReceived === "number") fields["Cash Received"] = input.cashReceived;

  if (input.whishExternalId) {
    fields["Whish External ID"] = input.whishExternalId;
  }

  if (productRecordIds.length > 0) {
    fields.Products = productRecordIds;
  }

  const data = await mutateAirtable(getOrdersTablePath(), "POST", {
    records: [{ fields }],
    typecast: true,
  });

  const record = data.records[0];
  if (!record) {
    throw new Error("Airtable did not return a created order record");
  }

  return {
    id: record.id,
    orderId,
    email: input.email,
    phone: input.phone,
    location: input.location,
    paymentMethod: input.paymentMethod,
    status,
    subtotal: input.subtotal,
    shipping: input.shipping,
    total: input.total,
    whishExternalId: input.whishExternalId,
    itemsText: formatOrderItems(input.items),
    items: input.items.map((item) => ({
      productId: item.id,
      title: item.title,
      size: normalizeSizeLabel(item.size),
      quantity: item.quantity,
      price: item.price,
    })),
    orderDate: new Date().toISOString(),
    productIds: productRecordIds,
    channel: input.channel ?? "Online",
    attendantId: input.attendantId ?? null,
    outlet: input.outlet ?? "",
    posSaleKey: input.posSaleKey ?? "",
    customerName: input.customerName ?? "",
    notes: input.notes ?? "",
    discount: input.discount ?? 0,
    promoCode: input.promoCode ?? "",
    exchangeOf: input.exchangeOf ?? "",
    exchangedItems: input.exchangedItems ?? [],
    cashReceived: typeof input.cashReceived === "number" ? input.cashReceived : null,
  };
}

export function formatOrderLineItems(items: OrderLineItem[]): string {
  return items
    .filter((item) => item.quantity > 0)
    .map((item) => {
      const body = `${item.title} | Size: ${normalizeSizeLabel(item.size)} | Qty: ${item.quantity} | $${item.price.toFixed(2)}`;
      return item.productId && isAirtableRecordId(item.productId) ? `${item.productId} | ${body}` : body;
    })
    .join("\n");
}

export function parseOrderLineItems(itemsText: string): OrderLineItem[] {
  return parseOrderItems(itemsText);
}

export async function getCustomerOrderByWhishExternalId(
  whishExternalId: string | number
): Promise<CustomerOrder | null> {
  const externalId = String(whishExternalId);
  const query = new URLSearchParams();
  query.set("pageSize", "1");
  query.set("filterByFormula", `{Whish External ID} = "${externalId.replace(/"/g, '\\"')}"`);

  const data = await fetchAirtable(`${getOrdersTablePath()}?${query.toString()}`);
  const record = data.records[0];
  return record ? mapRecordToCustomerOrder(record) : null;
}

export async function updateCustomerOrderStatusByWhishExternalId(
  whishExternalId: string | number,
  status: string
): Promise<CustomerOrder | null> {
  const existing = await getCustomerOrderByWhishExternalId(whishExternalId);
  if (!existing) return null;

  const previousStatus = existing.status;
  const data = await mutateAirtable(getOrdersTablePath(), "PATCH", {
    records: [
      {
        id: existing.id,
        fields: { Status: status },
      },
    ],
    typecast: true,
  });

  if (
    status === "Cancelled" &&
    previousStatus !== "Cancelled" &&
    existing.items.length > 0
  ) {
    await restoreStockForOrderItems(existing.items, existing.productIds, {
      reason: "Return",
      orderReference: existing.orderId,
      attendantId: existing.attendantId ?? undefined,
    });
  }

  const record = data.records[0];
  return record ? mapRecordToCustomerOrder(record) : existing;
}

export async function getProducts(): Promise<Product[]> {
  const tablePath = getProductsTablePath();

  const products: Product[] = [];
  let offset: string | undefined;

  do {
    const query = new URLSearchParams();
    query.set("pageSize", "100");
    if (offset) query.set("offset", offset);

    const data = await fetchAirtable(`${tablePath}?${query.toString()}`);
    products.push(...data.records.map(mapRecordToProduct));
    offset = data.offset;
  } while (offset);

  return attachSizeStockToProducts(products);
}

export async function getProductByRecordId(id: string): Promise<Product | null> {
  const record = await fetchAirtableRecord(`${getProductsTablePath()}/${id}`);
  if (!record) return null;
  const product = mapRecordToProduct(record);
  const sizeStock = await getSizeInventoryForProduct(id);
  const sizes = sizesFromStock(sizeStock);
  return {
    ...product,
    sizeStock,
    sizes: sizes.length ? sizes : product.sizes,
    stock: sizes.length ? sumSizeStock(sizeStock) : product.stock,
  };
}

export async function getProductById(id: string): Promise<Product | null> {
  if (isAirtableRecordId(id)) {
    const product = await getProductByRecordId(id);
    if (product) return product;
  }

  const products = await getProducts();
  return products.find((product) => product.id === id) ?? null;
}

export async function createProduct(input: ProductInput): Promise<Product> {
  const sizeStock = sanitizeSizeStock(input.sizeStock);
  const derivedSizes = sizesFromStock(sizeStock);
  const derivedStock = sumSizeStock(sizeStock);

  const includeCuration =
    input.featured !== undefined ||
    input.featuredOrder !== undefined ||
    input.showOnNewest !== undefined ||
    input.newestOrder !== undefined;

  const payload: ProductInput = {
    ...input,
    sizes: derivedSizes.length ? derivedSizes : input.sizes,
    stock: derivedSizes.length ? derivedStock : input.stock ?? null,
  };

  const data = await mutateAirtable(getProductsTablePath(), "POST", {
    records: [{ fields: productInputToFields(payload, { includeCuration }) }],
    typecast: true,
  });

  const record = data.records[0];
  if (!record) {
    throw new Error("Airtable did not return a created product record");
  }

  if (input.sizeStock) {
    await upsertSizeInventory(record.id, sizeStock);
  }

  return (await getProductByRecordId(record.id)) ?? mapRecordToProduct(record);
}

export async function updateProduct(
  id: string,
  input: Partial<ProductInput>
): Promise<Product | null> {
  const existing = await getProductByRecordId(id);
  if (!existing) return null;

  const includeCuration =
    input.featured !== undefined ||
    input.featuredOrder !== undefined ||
    input.showOnNewest !== undefined ||
    input.newestOrder !== undefined;

  const sizeStock =
    input.sizeStock !== undefined
      ? sanitizeSizeStock(input.sizeStock)
      : existing.sizeStock;
  const derivedSizes = sizesFromStock(sizeStock);
  const derivedStock = sumSizeStock(sizeStock);

  const merged: ProductInput = {
    title: input.title ?? existing.title,
    price: input.price ?? existing.price,
    description: input.description ?? existing.description,
    category: input.category ?? existing.category,
    collection:
      input.collection !== undefined ? input.collection : existing.collection,
    image: input.image !== undefined ? input.image : existing.image,
    stock:
      input.sizeStock !== undefined
        ? derivedStock
        : input.stock !== undefined
          ? input.stock
          : existing.stock,
    sizes:
      input.sizeStock !== undefined
        ? derivedSizes
        : input.sizes ?? existing.sizes,
    rating: input.rating !== undefined ? input.rating : existing.rating,
    featured: input.featured !== undefined ? input.featured : existing.featured,
    featuredOrder:
      input.featuredOrder !== undefined ? input.featuredOrder : existing.featuredOrder,
    showOnNewest:
      input.showOnNewest !== undefined ? input.showOnNewest : existing.showOnNewest,
    newestOrder:
      input.newestOrder !== undefined ? input.newestOrder : existing.newestOrder,
  };

  const data = await mutateAirtable(getProductsTablePath(), "PATCH", {
    records: [{ id, fields: productInputToFields(merged, { includeCuration }) }],
    typecast: true,
  });

  if (input.sizeStock !== undefined) {
    await upsertSizeInventory(id, sizeStock);
  }

  const record = data.records[0];
  return (await getProductByRecordId(id)) ?? (record ? mapRecordToProduct(record) : existing);
}

export async function deleteProduct(id: string): Promise<boolean> {
  const existing = await getProductByRecordId(id);
  if (!existing) return false;

  const rows = await listSizeInventoryRowsForProduct(id);
  for (const row of rows) {
    await deleteAirtableRecord(getSizeInventoryTablePath(), row.id);
  }

  await deleteAirtableRecord(getProductsTablePath(), id);
  return true;
}

async function listAllSizeInventoryRows(): Promise<SizeInventoryRow[]> {
  const tablePath = getSizeInventoryTablePath();
  const rows: SizeInventoryRow[] = [];
  let offset: string | undefined;

  do {
    const query = new URLSearchParams();
    query.set("pageSize", "100");
    if (offset) query.set("offset", offset);

    const data = await fetchAirtable(`${tablePath}?${query.toString()}`);
    for (const record of data.records) {
      const productIds = Array.isArray(record.fields.Product)
        ? record.fields.Product.filter(
            (item): item is string => typeof item === "string" && isAirtableRecordId(item)
          )
        : [];
      const productId = productIds[0];
      if (!productId) continue;

      const sizeRaw = firstString(record.fields.Size);
      if (!sizeRaw) continue;

      rows.push({
        id: record.id,
        productId,
        size: normalizeSizeLabel(sizeRaw),
        quantity: toNumber(record.fields["Quantity in Stock"]) ?? 0,
        barcode: firstString(record.fields.Barcode) ?? "",
      });
    }

    offset = data.offset;
  } while (offset);

  return rows;
}

async function listSizeInventoryRowsForProduct(
  productId: string
): Promise<SizeInventoryRow[]> {
  // Airtable ARRAYJOIN({Product}) returns primary-field names, not record IDs,
  // so FIND(recId, ...) never matches. Filter linked Product IDs in code instead.
  const rows = await listAllSizeInventoryRows();
  return rows.filter((row) => row.productId === productId);
}

async function attachSizeStockToProducts(products: Product[]): Promise<Product[]> {
  if (products.length === 0) return products;

  const rows = await listAllSizeInventoryRows();
  const byProduct = new Map<string, SizeStockMap>();

  for (const row of rows) {
    const current = byProduct.get(row.productId) ?? {};
    const size = row.size as ProductSize;
    if ((PRODUCT_SIZE_OPTIONS as readonly string[]).includes(size)) {
      current[size] = (current[size] ?? 0) + Math.max(0, row.quantity);
      byProduct.set(row.productId, current);
    }
  }

  return products.map((product) => {
    const sizeStock = byProduct.get(product.id) ?? {};
    const sizes = sizesFromStock(sizeStock);
    if (!sizes.length) {
      return { ...product, sizeStock: {} };
    }

    return {
      ...product,
      sizeStock,
      sizes,
      stock: sumSizeStock(sizeStock),
    };
  });
}

export async function getSizeInventoryForProduct(
  productId: string
): Promise<SizeStockMap> {
  const rows = await listSizeInventoryRowsForProduct(productId);
  const sizeStock: SizeStockMap = {};

  for (const row of rows) {
    const size = row.size as ProductSize;
    if ((PRODUCT_SIZE_OPTIONS as readonly string[]).includes(size)) {
      sizeStock[size] = (sizeStock[size] ?? 0) + Math.max(0, row.quantity);
    }
  }

  return sizeStock;
}

async function syncProductStockFromSizeMap(
  productId: string,
  sizeStock: SizeStockMap
): Promise<void> {
  const sizes = sizesFromStock(sizeStock);
  await mutateAirtable(getProductsTablePath(), "PATCH", {
    records: [
      {
        id: productId,
        fields: {
          Stock: sumSizeStock(sizeStock),
          Sizes: sizes,
        },
      },
    ],
    typecast: true,
  });
}

export async function upsertSizeInventory(
  productId: string,
  sizeStockInput: SizeStockMap
): Promise<SizeStockMap> {
  return withSharedStockLock(() => upsertSizeInventoryUnlocked(productId, sizeStockInput));
}

async function upsertSizeInventoryUnlocked(
  productId: string,
  sizeStockInput: SizeStockMap
): Promise<SizeStockMap> {
  const sizeStock = sanitizeSizeStock(sizeStockInput);
  const existingRows = await listSizeInventoryRowsForProduct(productId);
  const bySize = new Map(existingRows.map((row) => [row.size, row]));

  const creates: Array<Record<string, unknown>> = [];
  const updates: Array<{ id: string; fields: Record<string, unknown> }> = [];
  const deletes: string[] = [];

  for (const size of PRODUCT_SIZE_OPTIONS) {
    const qty = sizeStock[size] ?? 0;
    const existing = bySize.get(size);

    if (qty <= 0) {
      if (existing && existing.barcode) {
        updates.push({
          id: existing.id,
          fields: { "Quantity in Stock": 0 },
        });
      } else if (existing) {
        deletes.push(existing.id);
      }
      continue;
    }

    if (existing) {
      updates.push({
        id: existing.id,
        fields: { "Quantity in Stock": qty },
      });
    } else {
      creates.push({
        fields: {
          SKU: `${productId.slice(-6)}-${size.replace(/\s+/g, "")}`,
          Product: [productId],
          Size: size,
          "Quantity in Stock": qty,
        },
      });
    }
  }

  // Remove unexpected duplicate / unknown size rows
  for (const row of existingRows) {
    if (!(PRODUCT_SIZE_OPTIONS as readonly string[]).includes(row.size)) {
      deletes.push(row.id);
    }
  }

  // Airtable allows max 10 records per request
  for (let i = 0; i < creates.length; i += 10) {
    await mutateAirtable(getSizeInventoryTablePath(), "POST", {
      records: creates.slice(i, i + 10),
      typecast: true,
    });
  }

  for (let i = 0; i < updates.length; i += 10) {
    await mutateAirtable(getSizeInventoryTablePath(), "PATCH", {
      records: updates.slice(i, i + 10),
      typecast: true,
    });
  }

  for (const recordId of deletes) {
    await deleteAirtableRecord(getSizeInventoryTablePath(), recordId);
  }

  await syncProductStockFromSizeMap(productId, sizeStock);
  return sizeStock;
}

const stockLockContext = new AsyncLocalStorage<{ held: boolean }>();
let stockLockQueue: Promise<unknown> = Promise.resolve();

const STOCK_LOCK_LEASE_MS = 60_000;
const STOCK_LOCK_WAIT_MS = 90_000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseStockLease(value: unknown): { token: string; expiresAt: number } | null {
  const raw = firstString(value);
  if (!raw) return null;
  const [token, expires] = raw.split("|");
  const expiresAt = Number(expires);
  if (!token || !Number.isFinite(expiresAt)) return null;
  return { token, expiresAt };
}

async function acquireAirtableStockLease(): Promise<() => Promise<void>> {
  const token = randomUUID();
  const deadline = Date.now() + STOCK_LOCK_WAIT_MS;
  const settingsPath = getSettingsTablePath();

  while (Date.now() < deadline) {
    const query = new URLSearchParams();
    query.set("pageSize", "1");
    const current = await fetchAirtable(`${settingsPath}?${query.toString()}`);
    let settings = current.records[0];
    if (!settings) {
      const created = await mutateAirtable(settingsPath, "POST", {
        records: [{ fields: { Name: "Store" } }],
        typecast: true,
      });
      settings = created.records[0];
    }
    if (!settings) throw new Error("Unable to open the shared stock lock");

    const lease = parseStockLease(settings.fields["Stock Lock"]);
    if (lease && lease.expiresAt > Date.now()) {
      await sleep(250 + Math.floor(Math.random() * 250));
      continue;
    }

    await mutateAirtable(settingsPath, "PATCH", {
      records: [
        {
          id: settings.id,
          fields: { "Stock Lock": `${token}|${Date.now() + STOCK_LOCK_LEASE_MS}` },
        },
      ],
      typecast: true,
    });

    await sleep(150);
    const confirmed = await fetchAirtableRecord(`${settingsPath}/${settings.id}`);
    const held = parseStockLease(confirmed?.fields["Stock Lock"]);
    if (held?.token === token) {
      const settingsId = settings.id;
      return async () => {
        const latest = await fetchAirtableRecord(`${settingsPath}/${settingsId}`);
        if (parseStockLease(latest?.fields["Stock Lock"])?.token === token) {
          await mutateAirtable(settingsPath, "PATCH", {
            records: [{ id: settingsId, fields: { "Stock Lock": "" } }],
            typecast: true,
          });
        }
      };
    }
  }

  throw new Error("Shared stock is busy. Please try again.");
}

/**
 * Serializes shared-stock writes across online checkout and outlet POS sales.
 * Re-entrant within the same async call chain.
 */
export async function withSharedStockLock<T>(fn: () => Promise<T>): Promise<T> {
  if (stockLockContext.getStore()?.held) return fn();

  const run = async () => {
    const release = await acquireAirtableStockLease();
    try {
      return await stockLockContext.run({ held: true }, fn);
    } finally {
      await release().catch(() => undefined);
    }
  };

  const result = stockLockQueue.then(run, run);
  stockLockQueue = result.catch(() => undefined);
  return result;
}

async function recordStockMovements(
  movements: Array<{
    productId: string;
    size: string;
    change: number;
    context: StockMovementContext;
  }>
): Promise<void> {
  if (movements.length === 0) return;
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName =
    process.env.AIRTABLE_STOCK_MOVEMENTS_TABLE_NAME?.trim() || "Stock Movements";
  const path = `${baseId}/${encodeURIComponent(tableName)}`;
  const now = new Date().toISOString();

  for (let i = 0; i < movements.length; i += 10) {
    const chunk = movements.slice(i, i + 10);
    await mutateAirtable(path, "POST", {
      records: chunk.map((movement) => {
        const fields: Record<string, unknown> = {
          Movement: `${movement.context.reason} ${movement.change > 0 ? "+" : ""}${movement.change} ${movement.size}`,
          Product: [movement.productId],
          Size: movement.size,
          Change: movement.change,
          Reason: movement.context.reason,
          Time: now,
        };
        if (movement.context.orderReference) {
          fields["Order Reference"] = movement.context.orderReference;
        }
        if (movement.context.attendantId && isAirtableRecordId(movement.context.attendantId)) {
          fields.Attendant = [movement.context.attendantId];
        }
        return { fields };
      }),
      typecast: true,
    });
  }
}

export async function decrementSizeStock(
  productId: string,
  size: string,
  qty: number,
  context: StockMovementContext = { reason: "Adjustment" }
): Promise<SizeStockMap> {
  return withSharedStockLock(() => decrementSizeStockUnlocked(productId, size, qty, context));
}

async function decrementSizeStockUnlocked(
  productId: string,
  size: string,
  qty: number,
  context: StockMovementContext
): Promise<SizeStockMap> {
  if (qty < 1) throw new Error("Quantity must be at least 1");
  const normalized = normalizeSizeLabel(size) as ProductSize;
  if (!(PRODUCT_SIZE_OPTIONS as readonly string[]).includes(normalized)) {
    throw new Error(`Unsupported size: ${size}`);
  }

  const current = await getSizeInventoryForProduct(productId);
  const available = current[normalized] ?? 0;
  if (available < qty) {
    throw new Error(
      `Insufficient stock for size ${normalized}. Available: ${available}, requested: ${qty}`
    );
  }

  const next: SizeStockMap = {
    ...current,
    [normalized]: available - qty,
  };

  const updated = await upsertSizeInventory(productId, next);
  await recordStockMovements([
    { productId, size: normalized, change: -qty, context },
  ]).catch(() => undefined);
  return updated;
}

export async function restoreSizeStock(
  productId: string,
  size: string,
  qty: number,
  context: StockMovementContext = { reason: "Adjustment" }
): Promise<SizeStockMap> {
  return withSharedStockLock(() => restoreSizeStockUnlocked(productId, size, qty, context));
}

async function restoreSizeStockUnlocked(
  productId: string,
  size: string,
  qty: number,
  context: StockMovementContext
): Promise<SizeStockMap> {
  if (qty < 1) return getSizeInventoryForProduct(productId);
  const normalized = normalizeSizeLabel(size) as ProductSize;
  if (!(PRODUCT_SIZE_OPTIONS as readonly string[]).includes(normalized)) {
    throw new Error(`Unsupported size: ${size}`);
  }

  const current = await getSizeInventoryForProduct(productId);
  const next: SizeStockMap = {
    ...current,
    [normalized]: (current[normalized] ?? 0) + qty,
  };

  const updated = await upsertSizeInventory(productId, next);
  await recordStockMovements([
    { productId, size: normalized, change: qty, context },
  ]).catch(() => undefined);
  return updated;
}

export async function reserveStockForOrderItems(
  items: Array<{ id: string; size: string; quantity: number; title: string }>,
  context: StockMovementContext = { reason: "Online sale" }
): Promise<void> {
  return withSharedStockLock(async () => {
    const applied: Array<{ id: string; size: string; quantity: number }> = [];

    try {
      for (const item of items) {
        if (!isAirtableRecordId(item.id)) {
          throw new Error(`Cannot reserve stock for "${item.title}" — invalid product id`);
        }
        await decrementSizeStock(item.id, item.size, item.quantity, context);
        applied.push({ id: item.id, size: item.size, quantity: item.quantity });
      }
    } catch (error) {
      for (const item of applied.reverse()) {
        try {
          await restoreSizeStock(item.id, item.size, item.quantity, {
            ...context,
            reason: "Adjustment",
          });
        } catch {
          // Best-effort rollback
        }
      }
      throw error;
    }
  });
}

export async function restoreStockForOrderItems(
  items: OrderLineItem[],
  productIdsFallback: string[] = [],
  context: StockMovementContext = { reason: "Return" }
): Promise<void> {
  return withSharedStockLock(() =>
    restoreStockForOrderItemsUnlocked(items, productIdsFallback, context)
  );
}

async function restoreStockForOrderItemsUnlocked(
  items: OrderLineItem[],
  productIdsFallback: string[],
  context: StockMovementContext
): Promise<void> {
  const validFallbackIds = productIdsFallback.filter(isAirtableRecordId);

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const productId =
      item.productId && isAirtableRecordId(item.productId)
        ? item.productId
        : validFallbackIds.length === 1
          ? validFallbackIds[0]
          : validFallbackIds[index];

    if (!productId || item.quantity < 1) continue;

    try {
      await restoreSizeStock(productId, item.size, item.quantity, context);
    } catch {
      // Best-effort restore
    }
  }
}

export async function getFeaturedProducts(limit = 4): Promise<Product[]> {
  const products = await getProducts();
  return products
    .filter((product) => product.featured)
    .sort((a, b) => (a.featuredOrder ?? 999) - (b.featuredOrder ?? 999))
    .slice(0, limit);
}

export async function getNewestProducts(limit = 3): Promise<Product[]> {
  const products = await getProducts();
  return products
    .filter((product) => product.showOnNewest)
    .sort((a, b) => (a.newestOrder ?? 999) - (b.newestOrder ?? 999))
    .slice(0, limit);
}

export async function getOrders(options?: { status?: string }): Promise<CustomerOrder[]> {
  const tablePath = getOrdersTablePath();
  const orders: CustomerOrder[] = [];
  let offset: string | undefined;

  do {
    const query = new URLSearchParams();
    query.set("pageSize", "100");
    if (options?.status) {
      query.set(
        "filterByFormula",
        `{Status} = "${options.status.replace(/"/g, '\\"')}"`
      );
    }
    if (offset) query.set("offset", offset);

    const data = await fetchAirtable(`${tablePath}?${query.toString()}`);
    orders.push(...data.records.map(mapRecordToCustomerOrder));
    offset = data.offset;
  } while (offset);

  return orders.sort((a, b) => {
    const aTime = a.orderDate ? Date.parse(a.orderDate) : 0;
    const bTime = b.orderDate ? Date.parse(b.orderDate) : 0;
    return bTime - aTime;
  });
}

export async function getOrderById(recordId: string): Promise<CustomerOrder | null> {
  const record = await fetchAirtableRecord(`${getOrdersTablePath()}/${recordId}`);
  return record ? mapRecordToCustomerOrder(record) : null;
}

export type AirtableRecordData = AirtableRecord;

export async function listAirtableRecords(
  tableName: string,
  params: Record<string, string> = {}
): Promise<AirtableRecord[]> {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const path = `${baseId}/${encodeURIComponent(tableName)}`;
  const records: AirtableRecord[] = [];
  let offset: string | undefined;
  do {
    const query = new URLSearchParams(params);
    query.set("pageSize", "100");
    if (offset) query.set("offset", offset);
    const data = await fetchAirtable(`${path}?${query.toString()}`);
    records.push(...data.records);
    offset = data.offset;
  } while (offset);
  return records;
}

export async function createAirtableRecord(
  tableName: string,
  fields: Record<string, unknown>
): Promise<AirtableRecord> {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const data = await mutateAirtable(`${baseId}/${encodeURIComponent(tableName)}`, "POST", {
    records: [{ fields }],
    typecast: true,
  });
  const record = data.records[0];
  if (!record) throw new Error(`Airtable did not create a ${tableName} record`);
  return record;
}

export async function updateAirtableRecord(
  tableName: string,
  id: string,
  fields: Record<string, unknown>
): Promise<AirtableRecord> {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const data = await mutateAirtable(`${baseId}/${encodeURIComponent(tableName)}`, "PATCH", {
    records: [{ id, fields }],
    typecast: true,
  });
  const record = data.records[0];
  if (!record) throw new Error(`Airtable did not update a ${tableName} record`);
  return record;
}

export async function getOrderByPosSaleKey(saleKey: string): Promise<CustomerOrder | null> {
  const query = new URLSearchParams();
  query.set("pageSize", "1");
  query.set(
    "filterByFormula",
    `{POS Sale Key} = "${saleKey.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
  );
  const data = await fetchAirtable(`${getOrdersTablePath()}?${query.toString()}`);
  const record = data.records[0];
  return record ? mapRecordToCustomerOrder(record) : null;
}

export async function getOrderByOrderId(orderId: string): Promise<CustomerOrder | null> {
  const query = new URLSearchParams();
  query.set("pageSize", "1");
  query.set("filterByFormula", `{Order ID} = "${orderId.replace(/"/g, '\\"')}"`);

  const data = await fetchAirtable(`${getOrdersTablePath()}?${query.toString()}`);
  const record = data.records[0];
  return record ? mapRecordToCustomerOrder(record) : null;
}

export async function updateOrderStatus(
  recordId: string,
  status: OrderStatus
): Promise<CustomerOrder | null> {
  const existing = await getOrderById(recordId);
  if (!existing) return null;

  const previousStatus = existing.status;
  const cancelling = status === "Cancelled" && previousStatus !== "Cancelled";
  if (cancelling && !existing.exchangeOf && existing.exchangedItems.length > 0) {
    throw new Error("This sale has an exchange. Void the exchange before voiding this sale.");
  }

  const context: StockMovementContext = {
    reason: "Return",
    orderReference: existing.orderId,
    attendantId: existing.attendantId ?? undefined,
  };
  const returnedExchangeItems = existing.exchangeOf
    ? existing.exchangedItems
        .filter((item) => item.productId && isAirtableRecordId(item.productId))
        .map((item) => ({
          id: item.productId as string,
          size: item.size,
          quantity: item.quantity,
          title: item.title,
        }))
    : [];

  if (cancelling && returnedExchangeItems.length > 0) {
    return withSharedStockLock(async () => {
      await restoreStockForOrderItems(existing.items, existing.productIds, context);
      try {
        await reserveStockForOrderItems(returnedExchangeItems, { ...context, reason: "Outlet sale" });
      } catch (error) {
        await reserveStockForOrderItems(
          existing.items
            .filter((item) => item.productId && isAirtableRecordId(item.productId))
            .map((item) => ({
              id: item.productId as string,
              size: item.size,
              quantity: item.quantity,
              title: item.title,
            })),
          { ...context, reason: "Outlet sale" }
        ).catch(() => undefined);
        throw error;
      }
      const original = await getOrderByOrderId(existing.exchangeOf);
      if (original) {
        const remaining = subtractOrderLines(original.exchangedItems, existing.exchangedItems);
        await mutateAirtable(getOrdersTablePath(), "PATCH", {
          records: [{ id: original.id, fields: { "Exchanged Items": formatOrderLineItems(remaining) } }],
          typecast: true,
        });
      }
      const data = await mutateAirtable(getOrdersTablePath(), "PATCH", {
        records: [{ id: recordId, fields: { Status: status } }],
        typecast: true,
      });
      const record = data.records[0];
      return record ? mapRecordToCustomerOrder(record) : existing;
    });
  }

  const data = await mutateAirtable(getOrdersTablePath(), "PATCH", {
    records: [{ id: recordId, fields: { Status: status } }],
    typecast: true,
  });

  if (cancelling && existing.items.length > 0) {
    await restoreStockForOrderItems(existing.items, existing.productIds, context);
  }

  const record = data.records[0];
  return record ? mapRecordToCustomerOrder(record) : existing;
}

function orderLineKey(item: OrderLineItem): string {
  return `${item.productId ?? item.title}|${normalizeSizeLabel(item.size)}`;
}

export function subtractOrderLines(lines: OrderLineItem[], removed: OrderLineItem[]): OrderLineItem[] {
  const pending = new Map<string, number>();
  for (const item of removed) {
    const key = orderLineKey(item);
    pending.set(key, (pending.get(key) ?? 0) + item.quantity);
  }
  return lines
    .map((item) => {
      const key = orderLineKey(item);
      const take = Math.min(item.quantity, pending.get(key) ?? 0);
      pending.set(key, (pending.get(key) ?? 0) - take);
      return { ...item, quantity: item.quantity - take };
    })
    .filter((item) => item.quantity > 0);
}

export function addOrderLines(lines: OrderLineItem[], added: OrderLineItem[]): OrderLineItem[] {
  const merged = lines.map((item) => ({ ...item }));
  for (const item of added) {
    const existing = merged.find((line) => orderLineKey(line) === orderLineKey(item));
    if (existing) existing.quantity += item.quantity;
    else merged.push({ ...item });
  }
  return merged;
}

export async function getCustomers(): Promise<CustomerSummary[]> {
  const orders = await getOrders();
  const grouped = new Map<string, CustomerSummary>();

  for (const order of orders) {
    const key = order.email.trim().toLowerCase() || order.phone.trim();
    if (!key) continue;

    const existing = grouped.get(key);
    const orderDate = order.orderDate;

    if (!existing) {
      grouped.set(key, {
        email: order.email,
        phone: order.phone,
        orderCount: 1,
        totalSpent: order.total,
        lastOrderDate: orderDate,
      });
      continue;
    }

    existing.orderCount += 1;
    existing.totalSpent += order.total;
    if (
      orderDate &&
      (!existing.lastOrderDate || Date.parse(orderDate) > Date.parse(existing.lastOrderDate))
    ) {
      existing.lastOrderDate = orderDate;
    }
    if (!existing.phone && order.phone) {
      existing.phone = order.phone;
    }
  }

  return Array.from(grouped.values()).sort((a, b) => {
    const aTime = a.lastOrderDate ? Date.parse(a.lastOrderDate) : 0;
    const bTime = b.lastOrderDate ? Date.parse(b.lastOrderDate) : 0;
    return bTime - aTime;
  });
}

export async function getCustomerOrders(email: string): Promise<CustomerOrder[]> {
  const normalizedEmail = email.trim().toLowerCase();
  const orders = await getOrders();
  return orders.filter((order) => order.email.trim().toLowerCase() === normalizedEmail);
}

export type AppWhishEnvironment = "sandbox" | "production";

function getSettingsTablePath(): string {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName =
    process.env.AIRTABLE_SETTINGS_TABLE_NAME?.trim() || "App Settings";
  return `${baseId}/${encodeURIComponent(tableName)}`;
}

function parseWhishEnvironment(value: unknown): AppWhishEnvironment | null {
  const raw =
    typeof value === "string"
      ? value
      : Array.isArray(value) && typeof value[0] === "string"
        ? value[0]
        : "";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "production" || normalized === "live") return "production";
  if (normalized === "sandbox") return "sandbox";
  return null;
}

export async function getAppWhishEnvironment(): Promise<AppWhishEnvironment | null> {
  try {
    const query = new URLSearchParams();
    query.set("pageSize", "1");
    const data = await fetchAirtable(`${getSettingsTablePath()}?${query.toString()}`);
    const record = data.records[0];
    if (!record) return null;
    return parseWhishEnvironment(
      record.fields["Whish Environment"] ?? record.fields.Environment
    );
  } catch {
    return null;
  }
}

export async function setAppWhishEnvironment(
  environment: AppWhishEnvironment
): Promise<AppWhishEnvironment> {
  try {
    const query = new URLSearchParams();
    query.set("pageSize", "1");
    const existing = await fetchAirtable(
      `${getSettingsTablePath()}?${query.toString()}`
    );
    const record = existing.records[0];

    if (record) {
      await mutateAirtable(getSettingsTablePath(), "PATCH", {
        records: [
          {
            id: record.id,
            fields: { "Whish Environment": environment },
          },
        ],
        typecast: true,
      });
      return environment;
    }

    await mutateAirtable(getSettingsTablePath(), "POST", {
      records: [
        {
          fields: {
            Name: "Store",
            "Whish Environment": environment,
          },
        },
      ],
      typecast: true,
    });

    return environment;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("NOT_FOUND") ||
      message.includes("403") ||
      message.includes("404") ||
      message.includes("INVALID_PERMISSIONS")
    ) {
      throw new Error(
        'Create an Airtable table named "App Settings" with fields Name (text) and Whish Environment (single select: sandbox, production), then try again.'
      );
    }
    throw error;
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeOrderNotifyEmails(value: unknown): string[] {
  const raw =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string").join("\n")
        : "";

  const seen = new Set<string>();
  const emails: string[] = [];

  for (const part of raw.split(/[\n,;]+/)) {
    const email = part.trim().toLowerCase();
    if (!email || !EMAIL_PATTERN.test(email) || seen.has(email)) continue;
    seen.add(email);
    emails.push(email);
  }

  return emails;
}

function settingsFieldMissingError(error: unknown, fieldLabel: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("NOT_FOUND") ||
    message.includes("403") ||
    message.includes("404") ||
    message.includes("INVALID_PERMISSIONS") ||
    message.includes("UNKNOWN_FIELD_NAME")
  ) {
    return new Error(
      `Add an "${fieldLabel}" (long text) field to the Airtable App Settings table, then try again.`
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function getOrderNotifyEmails(): Promise<string[]> {
  try {
    const query = new URLSearchParams();
    query.set("pageSize", "1");
    const data = await fetchAirtable(`${getSettingsTablePath()}?${query.toString()}`);
    const record = data.records[0];
    if (!record) return [];
    return normalizeOrderNotifyEmails(
      record.fields["Order Notify Emails"] ?? record.fields.OrderNotifyEmails
    );
  } catch (error) {
    throw settingsFieldMissingError(error, "Order Notify Emails");
  }
}

export async function setOrderNotifyEmails(emails: string[]): Promise<string[]> {
  const normalized = normalizeOrderNotifyEmails(emails.join("\n"));
  const joined = normalized.join("\n");

  try {
    const query = new URLSearchParams();
    query.set("pageSize", "1");
    const existing = await fetchAirtable(
      `${getSettingsTablePath()}?${query.toString()}`
    );
    const record = existing.records[0];

    if (record) {
      await mutateAirtable(getSettingsTablePath(), "PATCH", {
        records: [
          {
            id: record.id,
            fields: { "Order Notify Emails": joined },
          },
        ],
        typecast: true,
      });
      return normalized;
    }

    await mutateAirtable(getSettingsTablePath(), "POST", {
      records: [
        {
          fields: {
            Name: "Store",
            "Order Notify Emails": joined,
          },
        },
      ],
      typecast: true,
    });

    return normalized;
  } catch (error) {
    throw settingsFieldMissingError(error, "Order Notify Emails");
  }
}

function getProductTypesTablePath(): string {
  const baseId = requiredEnv("AIRTABLE_BASE_ID");
  const tableName =
    process.env.AIRTABLE_PRODUCT_TYPES_TABLE_NAME?.trim() || "Product Types";
  return `${baseId}/${encodeURIComponent(tableName)}`;
}

function mapRecordToProductType(record: AirtableRecord): ProductType | null {
  const name = firstString(getField(record, ["Name"]))?.trim() ?? "";
  const gender = normalizeProductTypeGender(
    firstString(getField(record, ["Gender"])) ?? ""
  );
  if (!name || !gender) return null;

  return {
    id: record.id,
    name,
    gender,
    sortOrder: toNumber(getField(record, ["Sort Order"])) ?? 0,
    // Airtable omits unchecked checkboxes; treat missing as inactive.
    active: toBoolean(getField(record, ["Active"])),
  };
}

function productTypesTableMissingError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("NOT_FOUND") ||
    message.includes("403") ||
    message.includes("404") ||
    message.includes("INVALID_PERMISSIONS")
  ) {
    return new Error(
      'Create an Airtable table named "Product Types" with fields Name (text), Gender (MEN/WOMEN), Sort Order (number), and Active (checkbox), then try again.'
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function listProductTypeRecords(): Promise<ProductType[]> {
  try {
    const types: ProductType[] = [];
    let offset: string | undefined;

    do {
      const query = new URLSearchParams();
      query.set("pageSize", "100");
      if (offset) query.set("offset", offset);

      const data = await fetchAirtable(
        `${getProductTypesTablePath()}?${query.toString()}`
      );
      for (const record of data.records) {
        const mapped = mapRecordToProductType(record);
        if (mapped) types.push(mapped);
      }
      offset = data.offset;
    } while (offset);

    return types.sort(
      (a, b) =>
        a.gender.localeCompare(b.gender) ||
        a.sortOrder - b.sortOrder ||
        a.name.localeCompare(b.name)
    );
  } catch (error) {
    throw productTypesTableMissingError(error);
  }
}

export async function ensureDefaultProductTypes(): Promise<ProductType[]> {
  const existing = await listProductTypeRecords();
  if (existing.length > 0) return existing;

  const records: Array<{ fields: Record<string, unknown> }> = [];
  for (const gender of PRODUCT_TYPE_GENDERS) {
    DEFAULT_PRODUCT_TYPES[gender].forEach((name, index) => {
      records.push({
        fields: {
          Name: name,
          Gender: gender,
          "Sort Order": index + 1,
          Active: true,
        },
      });
    });
  }

  try {
    for (let i = 0; i < records.length; i += 10) {
      const chunk = records.slice(i, i + 10);
      await mutateAirtable(getProductTypesTablePath(), "POST", {
        records: chunk,
        typecast: true,
      });
    }
  } catch (error) {
    throw productTypesTableMissingError(error);
  }

  return listProductTypeRecords();
}

export async function getProductTypes(options?: {
  gender?: ProductTypeGender | null;
  activeOnly?: boolean;
  ensureDefaults?: boolean;
}): Promise<ProductType[]> {
  const types = options?.ensureDefaults
    ? await ensureDefaultProductTypes()
    : await listProductTypeRecords();

  return types.filter((type) => {
    if (options?.activeOnly && !type.active) return false;
    if (options?.gender && type.gender !== options.gender) return false;
    return true;
  });
}

export async function createProductType(
  input: ProductTypeInput
): Promise<ProductType> {
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Name is required");
  if (!PRODUCT_TYPE_GENDERS.includes(input.gender)) {
    throw new Error("Gender must be MEN or WOMEN");
  }

  const existing = await listProductTypeRecords();
  const duplicate = existing.find(
    (type) =>
      type.gender === input.gender &&
      type.name.toLowerCase() === name.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`"${name}" already exists for ${input.gender}`);
  }

  const sameGender = existing.filter((type) => type.gender === input.gender);
  const nextOrder =
    input.sortOrder ??
    (sameGender.length
      ? Math.max(...sameGender.map((type) => type.sortOrder)) + 1
      : 1);

  try {
    const data = await mutateAirtable(getProductTypesTablePath(), "POST", {
      records: [
        {
          fields: {
            Name: name,
            Gender: input.gender,
            "Sort Order": nextOrder,
            Active: input.active !== false,
          },
        },
      ],
      typecast: true,
    });

    const record = data.records[0];
    const mapped = record ? mapRecordToProductType(record) : null;
    if (!mapped) throw new Error("Airtable did not return a created product type");
    return mapped;
  } catch (error) {
    throw productTypesTableMissingError(error);
  }
}

async function cascadeRenameProductCollection(
  oldName: string,
  newName: string
): Promise<void> {
  const products = await getProducts();
  const matches = products.filter(
    (product) =>
      product.collection &&
      product.collection.toLowerCase() === oldName.toLowerCase()
  );
  if (matches.length === 0) return;

  for (let i = 0; i < matches.length; i += 10) {
    const chunk = matches.slice(i, i + 10);
    await mutateAirtable(getProductsTablePath(), "PATCH", {
      records: chunk.map((product) => ({
        id: product.id,
        fields: { Collection: newName },
      })),
      typecast: true,
    });
  }
}

export async function updateProductType(
  id: string,
  input: Partial<ProductTypeInput>
): Promise<ProductType | null> {
  const existingList = await listProductTypeRecords();
  const existing = existingList.find((type) => type.id === id);
  if (!existing) return null;

  const nextName =
    input.name !== undefined
      ? input.name.trim().replace(/\s+/g, " ")
      : existing.name;
  if (!nextName) throw new Error("Name is required");

  const nextGender = input.gender ?? existing.gender;
  if (!PRODUCT_TYPE_GENDERS.includes(nextGender)) {
    throw new Error("Gender must be MEN or WOMEN");
  }

  const duplicate = existingList.find(
    (type) =>
      type.id !== id &&
      type.gender === nextGender &&
      type.name.toLowerCase() === nextName.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`"${nextName}" already exists for ${nextGender}`);
  }

  const fields: Record<string, unknown> = {
    Name: nextName,
    Gender: nextGender,
  };
  if (input.sortOrder !== undefined) fields["Sort Order"] = input.sortOrder;
  if (input.active !== undefined) fields.Active = input.active;

  try {
    const data = await mutateAirtable(getProductTypesTablePath(), "PATCH", {
      records: [{ id, fields }],
      typecast: true,
    });

    if (nextName !== existing.name) {
      await cascadeRenameProductCollection(existing.name, nextName);
    }

    const record = data.records[0];
    return record
      ? mapRecordToProductType(record)
      : { ...existing, name: nextName, gender: nextGender };
  } catch (error) {
    throw productTypesTableMissingError(error);
  }
}

export async function deleteProductType(id: string): Promise<boolean> {
  const existing = (await listProductTypeRecords()).find(
    (type) => type.id === id
  );
  if (!existing) return false;

  try {
    await deleteAirtableRecord(getProductTypesTablePath(), id);
    return true;
  } catch (error) {
    throw productTypesTableMissingError(error);
  }
}
