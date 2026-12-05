import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { canManageProperty } from "@/lib/ownership";

/**
 * Manage the private booking-calendar token (Property.calendarShareToken).
 *   GET    → { calendarShareToken: string | null }
 *   POST   → mint a new token (invalidates the previous URL)
 *   DELETE → disable the private calendar
 * Kept separate from rotate-feed-token: that token is shared with booking
 * platforms, this one exposes guest names and must stay with the host.
 */
async function authorize(paramsPromise: Promise<{ id: string }>) {
  const session = await getSession();
  if (!session) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const { id } = await paramsPromise;
  const numId = parseInt(id);
  if (isNaN(numId)) return { error: NextResponse.json({ error: "Invalid ID" }, { status: 400 }) };
  if (!(await canManageProperty(numId, session.userId, session.role))) {
    return { error: NextResponse.json({ error: "Not found" }, { status: 404 }) };
  }
  return { session, propertyId: numId };
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authorize(params);
    if ("error" in auth) return auth.error;
    const property = await prisma.property.findUnique({
      where: { id: auth.propertyId },
      select: { calendarShareToken: true },
    });
    if (!property) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ calendarShareToken: property.calendarShareToken });
  } catch (err) {
    console.error("Route error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authorize(params);
    if ("error" in auth) return auth.error;
    // 24 random bytes → exactly 32 base64url characters (the route checks this shape).
    const calendarShareToken = randomBytes(24).toString("base64url");
    await prisma.property.update({
      where: { id: auth.propertyId },
      data: { calendarShareToken },
    });
    await logAudit(auth.session.userId, "update", "property", auth.propertyId, { calendarShareTokenRotated: true });
    return NextResponse.json({ calendarShareToken });
  } catch (err) {
    console.error("Route error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await authorize(params);
    if ("error" in auth) return auth.error;
    await prisma.property.update({
      where: { id: auth.propertyId },
      data: { calendarShareToken: null },
    });
    await logAudit(auth.session.userId, "update", "property", auth.propertyId, { calendarShareTokenCleared: true });
    return NextResponse.json({ calendarShareToken: null });
  } catch (err) {
    console.error("Route error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
