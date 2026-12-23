import { NextResponse } from "next/server";
import { searchPosPickups } from "@/lib/pos";
import { withPosAttendant } from "@/lib/pos-http";

export async function GET(request: Request) {
  return withPosAttendant(request, async () => {
    const query = new URL(request.url).searchParams.get("q") ?? "";
    return NextResponse.json({ pickups: await searchPosPickups(query) });
  });
}
