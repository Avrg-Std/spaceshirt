import { NextResponse } from "next/server";
import { withAdminAuth } from "@/lib/admin-api";
import { listPosAttendants, savePosAttendant } from "@/lib/pos";

export async function GET() {
  return withAdminAuth(async () =>
    NextResponse.json({ attendants: await listPosAttendants(false) })
  );
}

export async function POST(request: Request) {
  return withAdminAuth(async () => {
    const body = (await request.json()) as {
      id?: string;
      name?: string;
      outlet?: string;
      pin?: string;
      active?: boolean;
    };
    const name = body.name?.trim() ?? "";
    const outlet = body.outlet?.trim() || "Outlet";
    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }
    const attendant = await savePosAttendant({
      id: body.id,
      name,
      outlet,
      pin: body.pin?.trim(),
      active: body.active ?? true,
    });
    return NextResponse.json({ attendant });
  });
}
