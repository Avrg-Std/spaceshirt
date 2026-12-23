import { NextResponse } from "next/server";
import { voidPosSale } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  return withPosAttendant(request, async () => {
    const { id } = await context.params;
    const saleId = Number(id);
    if (!Number.isInteger(saleId)) {
      return NextResponse.json({ error: "Invalid sale" }, { status: 400 });
    }
    return NextResponse.json({ sale: await voidPosSale(saleId) });
  });
}
