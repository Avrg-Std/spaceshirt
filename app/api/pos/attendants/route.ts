import { NextResponse } from "next/server";
import { listPosAttendants } from "@/lib/pos";

export async function GET() {
  try {
    return NextResponse.json({ attendants: await listPosAttendants(true) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load attendants";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
