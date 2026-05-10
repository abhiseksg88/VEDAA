import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const run = await db.getRun(params.id);
  if (!run) return NextResponse.json({ error: "not found" }, { status: 404 });
  const tickets = await db.listTickets(params.id);
  return NextResponse.json({ run, tickets });
}
