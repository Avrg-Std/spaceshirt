import { NextResponse } from "next/server";
import { POS_PAYMENT_METHODS, exchangePosSale, type PosPaymentMethod } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  return withPosAttendant(request, async (attendant) => {
    const { id } = await context.params;
    const saleId = Number(id);
    if (!Number.isInteger(saleId)) {
      return NextResponse.json({ error: "Sale not found" }, { status: 400 });
    }
    const body = (await request.json()) as {
      saleKey?: string;
      paymentMethod?: string;
      returned?: { stockId?: number; quantity?: number };
      replacement?: { stockId?: number; quantity?: number };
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
    const returned = {
      stockId: Number(body.returned?.stockId),
      quantity: Number(body.returned?.quantity),
    };
    const replacement = {
      stockId: Number(body.replacement?.stockId),
      quantity: Number(body.replacement?.quantity),
    };
    for (const line of [returned, replacement]) {
      if (!Number.isInteger(line.stockId) || !Number.isInteger(line.quantity) || line.quantity < 1) {
        return NextResponse.json({ error: "Invalid exchange items" }, { status: 400 });
      }
    }
    const result = await exchangePosSale(attendant, saleId, {
      saleKey,
      paymentMethod,
      returned,
      replacement,
      notes: typeof body.notes === "string" ? body.notes : "",
      cashReceived: typeof body.cashReceived === "number" ? body.cashReceived : undefined,
    });
    return NextResponse.json(result, { status: result.duplicate ? 200 : 201 });
  });
}
