import { NextResponse } from "next/server";
import { getPosDailySummary } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async () => {
    return NextResponse.json({ summary: await getPosDailySummary() });
  });
}
