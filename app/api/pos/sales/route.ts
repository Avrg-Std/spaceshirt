import { NextResponse } from "next/server";
import {
  POS_PAYMENT_METHODS,
  createPosSale,
  listPosSales,
  type PosPaymentMethod,
} from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async () => {
    const url = new URL(request.url);
    const today = url.searchParams.get("today") !== "0";
    return NextResponse.json({ sales: await listPosSales({ today }) });
  });
}

export async function POST(request: Request) {
  return withPosAttendant(request, async (attendant) => {
    const body = (await request.json()) as {
      saleKey?: string;
      paymentMethod?: string;
      items?: Array<{ stockId?: number; quantity?: number }>;
      discount?: { promoCode?: string; type?: string; value?: number };
      customer?: { name?: string; phone?: string; email?: string };
      notes?: string;
      cashReceived?: number;
    };

    const saleKey = typeof body.saleKey === "string" ? body.saleKey.trim() : "";
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(saleKey)) {
      return NextResponse.json({ error: "A valid sale key is required" }, { status: 400 });
    }
    const paymentMethod = body.paymentMethod as PosPaymentMethod;
    if (!POS_PAYMENT_METHODS.includes(paymentMethod)) {
      return NextResponse.json({ error: "Invalid payment method" }, { status: 400 });
    }
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) {
      return NextResponse.json({ error: "The ticket is empty" }, { status: 400 });
    }
    const lines = items.map((item) => ({
      stockId: Number(item.stockId),
      quantity: Number(item.quantity),
    }));
    if (
      lines.some(
        (line) =>
          !Number.isInteger(line.stockId) ||
          !Number.isInteger(line.quantity) ||
          line.quantity < 1
      )
    ) {
      return NextResponse.json({ error: "Invalid sale items" }, { status: 400 });
    }

    const discountType = body.discount?.type;
    const result = await createPosSale(attendant, {
      saleKey,
      paymentMethod,
      items: lines,
      discount: body.discount
        ? {
            promoCode: typeof body.discount.promoCode === "string" ? body.discount.promoCode : "",
            type: discountType === "Percent" || discountType === "Amount" ? discountType : undefined,
            value: typeof body.discount.value === "number" ? body.discount.value : undefined,
          }
        : undefined,
      customer: {
        name: typeof body.customer?.name === "string" ? body.customer.name : "",
        phone: typeof body.customer?.phone === "string" ? body.customer.phone : "",
        email: typeof body.customer?.email === "string" ? body.customer.email : "",
      },
      notes: typeof body.notes === "string" ? body.notes : "",
      cashReceived: typeof body.cashReceived === "number" ? body.cashReceived : undefined,
    });
    return NextResponse.json(result, { status: result.duplicate ? 200 : 201 });
  });
}
