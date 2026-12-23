import "server-only";

import { NextResponse } from "next/server";
import { authenticatePos, type PosAttendant } from "@/lib/pos";

export async function withPosAttendant(
  request: Request,
  handler: (attendant: PosAttendant) => Promise<Response>
): Promise<Response> {
  try {
    const attendant = await authenticatePos(request);
    if (!attendant) {
      return NextResponse.json({ error: "Sign in again to continue" }, { status: 401 });
    }
    return await handler(attendant);
  } catch (error) {
    const message = error instanceof Error ? error.message : "POS request failed";
    const status = /stock|available|not found/i.test(message) ? 409 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
