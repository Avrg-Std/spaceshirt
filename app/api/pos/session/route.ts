import { NextResponse } from "next/server";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async (attendant) => NextResponse.json({ attendant }));
}
