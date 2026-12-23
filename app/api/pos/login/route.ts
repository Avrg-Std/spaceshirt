import { NextResponse } from "next/server";
import { loginPosAttendant } from "@/lib/pos";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { attendantId?: number; pin?: string };
    const attendantId = Number(body.attendantId);
    const pin = typeof body.pin === "string" ? body.pin.trim() : "";
    if (!Number.isInteger(attendantId) || !pin) {
      return NextResponse.json({ error: "Choose an attendant and enter a PIN" }, { status: 400 });
    }
    const session = await loginPosAttendant(attendantId, pin);
    if (!session) {
      return NextResponse.json({ error: "Incorrect PIN" }, { status: 401 });
    }
    return NextResponse.json(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to sign in";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
