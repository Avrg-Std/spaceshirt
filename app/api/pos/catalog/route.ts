import { NextResponse } from "next/server";
import { getPosCatalog } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async () =>
    NextResponse.json({ products: await getPosCatalog(), currency: "USD" })
  );
}
