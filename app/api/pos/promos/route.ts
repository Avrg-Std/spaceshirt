import { NextResponse } from "next/server";
import { lookupPosPromo } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async () => {
    const code = new URL(request.url).searchParams.get("code") ?? "";
    const promo = await lookupPosPromo(code);
    if (!promo) {
      return NextResponse.json({ error: "That promo code is not active" }, { status: 404 });
    }
    return NextResponse.json({ promo });
  });
}
