import { NextResponse } from "next/server";
import { stopProjectSession } from "@/lib/project-runtime";

export async function POST() {
  try {
    await stopProjectSession();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
