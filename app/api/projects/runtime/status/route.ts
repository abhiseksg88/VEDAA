import { NextResponse } from "next/server";
import { getActiveSession } from "@/lib/project-runtime";

export async function GET() {
  const session = getActiveSession();
  return NextResponse.json({ session });
}
