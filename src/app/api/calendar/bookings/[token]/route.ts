import { NextRequest, NextResponse } from "next/server";
import { generateBookingCalendar } from "@/lib/booking-calendar";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * GET /api/calendar/bookings/<calendarShareToken>.ics
 *
 * Private booking calendar with guest names and booking details, for the
 * host's own calendar app. The token in the path is the only credential, so
 * every miss is an indistinguishable 404. Never paste this URL into a
 * booking platform: use the /api/calendar/feed/... export URLs for those.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const ip = clientIp(request);
    const rl = checkRateLimit(`booking-calendar:${ip}`, 30, 60);
    if (!rl.ok) {
      return new NextResponse("Rate limit exceeded", {
        status: 429,
        headers: { "Retry-After": String(rl.resetSeconds) },
      });
    }

    const { token: segment } = await params;
    const token = segment.replace(/\.ics$/i, "");
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
      return new NextResponse("Not found", { status: 404 });
    }

    const property = await prisma.property.findUnique({
      where: { calendarShareToken: token },
      select: { id: true },
    });
    if (!property) return new NextResponse("Not found", { status: 404 });

    const ical = await generateBookingCalendar(property.id);
    if (!ical) return new NextResponse("Not found", { status: 404 });

    return new NextResponse(ical, {
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(ical, "utf8")),
        "Content-Disposition": 'inline; filename="bookings.ics"',
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch (err) {
    console.error("Booking calendar error:", err);
    return new NextResponse("Internal server error", { status: 500 });
  }
}
