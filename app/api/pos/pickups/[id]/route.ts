import { NextResponse } from "next/server";
import { markPosPickup } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  return withPosAttendant(request, async (attendant) => {
    const { id } = await context.params;
    const pickupId = Number(id);
    if (!Number.isInteger(pickupId)) {
      return NextResponse.json({ error: "Online order not found" }, { status: 400 });
    }
    return NextResponse.json({ pickup: await markPosPickup(pickupId, attendant) });
  });
}
