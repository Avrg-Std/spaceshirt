import { NextResponse } from "next/server";
import { withAdminAuth } from "@/lib/admin-api";
import { listPosPromos, savePosPromo } from "@/lib/pos";

export async function GET() {
  return withAdminAuth(async () => NextResponse.json({ promos: await listPosPromos(false) }));
}

export async function POST(request: Request) {
  return withAdminAuth(async () => {
    try {
      const body = (await request.json()) as {
        id?: string;
        code?: string;
        type?: string;
        value?: number;
        active?: boolean;
        expires?: string | null;
      };
      const type = body.type === "Amount" ? "Amount" : "Percent";
      const promo = await savePosPromo({
        id: body.id,
        code: typeof body.code === "string" ? body.code : "",
        type,
        value: Number(body.value),
        active: body.active ?? true,
        expires: typeof body.expires === "string" && body.expires ? body.expires : null,
      });
      return NextResponse.json({ promo });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to save promo code";
      return NextResponse.json({ error: message }, { status: 400 });
    }
  });
}
