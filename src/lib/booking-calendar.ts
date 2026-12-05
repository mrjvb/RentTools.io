import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { PLATFORM_PRESETS } from "@/lib/platforms";

/**
 * Private booking calendar — an owner-only iCal feed that shows who is
 * staying, not just which nights are taken.
 *
 * This is deliberately separate from lib/feed.ts. The platform feeds are
 * imported by Airbnb / Booking.com, so they must stay inventory-only
 * ("Blocked", cleaning buffers merged in, no guest data). This feed is for
 * the host's own calendar app (Google Calendar, Apple Calendar, Outlook)
 * and is gated by Property.calendarShareToken, which is never shown next to
 * the platform export URLs.
 */

export interface BookingCalendarEvent {
  uid: string;
  summary: string;
  description: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD, exclusive
}

/** How far back finished stays remain visible in the subscribed calendar. */
const HISTORY_DAYS = 90;

export function platformLabel(slug: string | null | undefined): string {
  const key = slug || "direct";
  const preset = PLATFORM_PRESETS.find((p) => p.slug === key);
  if (preset) return preset.displayName;
  return key.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Every UID begins with `renttool-`: calendar-sync drops inbound events with
 * that prefix, so subscribing a RentTools property to this feed by mistake
 * cannot import the host's own bookings back as new ones.
 */
function eventUid(...parts: Array<string | number>): string {
  const digest = createHash("sha256").update(parts.map(String).join("\u001f")).digest("hex").slice(0, 32);
  return `renttool-booking-${digest}@renttools`;
}

function isoDate(d: Date): string {
  return d.toISOString().substring(0, 10);
}

type ReservationRow = {
  id: number;
  name: string;
  checkIn: Date;
  checkOut: Date;
  platform: string | null;
  linkedEventUid: string | null;
  linkedEventPlatform: string | null;
  linkedEventRole: string | null;
  phone: string | null;
  bookedGuestCount: number | null;
  guests: Array<{ fullName: string }>;
};

type EventRow = {
  platform: string;
  uid: string;
  summary: string;
  description: string;
  startDate: string;
  endDate: string;
};

/**
 * Pure mapping from stored rows to calendar events (unit-tested).
 *
 * - Each reservation becomes one event titled with the guest/booking name and
 *   its channel, with party size, phone and registered guest names listed.
 * - Each imported platform event becomes an event too, unless a reservation
 *   is linked to it (then the reservation already represents that stay). Its
 *   title is the platform's own SUMMARY and its body the imported DESCRIPTION
 *   (Airbnb puts the reservation URL and phone digits there).
 */
export function buildBookingCalendarEvents(
  propertyId: number,
  reservations: ReservationRow[],
  events: EventRow[],
): BookingCalendarEvent[] {
  const linked = new Set(
    reservations
      .filter((r) => r.linkedEventUid)
      .map((r) => `${r.linkedEventPlatform || r.platform || "airbnb"}\u001f${r.linkedEventUid}`),
  );
  const sourceByKey = new Map(events.map((e) => [`${e.platform}\u001f${e.uid}`, e]));

  const out: BookingCalendarEvent[] = [];

  for (const r of reservations) {
    const channel = r.linkedEventRole === "extension" ? "direct" : r.platform || "airbnb";
    const lines: string[] = [`Channel: ${platformLabel(channel)}`];
    if (r.linkedEventRole === "extension" && r.linkedEventPlatform) {
      lines.push(`Extra nights added to the ${platformLabel(r.linkedEventPlatform)} stay`);
    }
    if (r.bookedGuestCount) lines.push(`Guests: ${r.bookedGuestCount}`);
    if (r.phone) lines.push(`Phone: ${r.phone}`);
    const names = r.guests.map((g) => g.fullName.trim()).filter(Boolean);
    if (names.length > 0) lines.push(`Registered guests: ${names.join(", ")}`);
    const source = r.linkedEventUid
      ? sourceByKey.get(`${r.linkedEventPlatform || r.platform || "airbnb"}\u001f${r.linkedEventUid}`)
      : undefined;
    if (source?.description) lines.push("", source.description);

    const name = r.name.trim() || "Reservation";
    out.push({
      uid: eventUid("reservation", propertyId, r.id),
      summary: `${name} (${platformLabel(channel)})`,
      description: lines.join("\n"),
      startDate: isoDate(r.checkIn),
      endDate: isoDate(r.checkOut),
    });
  }

  for (const e of events) {
    if (linked.has(`${e.platform}\u001f${e.uid}`)) continue;
    const label = platformLabel(e.platform);
    const title = e.summary.trim() || "Reserved";
    out.push({
      uid: eventUid("event", propertyId, e.platform, e.uid),
      summary: `${title} (${label})`,
      description: [`Channel: ${label}`, ...(e.description ? ["", e.description] : [])].join("\n"),
      startDate: e.startDate,
      endDate: e.endDate,
    });
  }

  return out
    .filter((e) => e.endDate > e.startDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.summary.localeCompare(b.summary));
}

/** RFC 5545 TEXT escaping. */
export function escapeICalText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/**
 * Fold a content line at 75 octets (RFC 5545 §3.1) without splitting a
 * multi-byte UTF-8 character.
 */
export function foldICalLine(line: string): string {
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    const limit = parts.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

export function serializeBookingCalendar(events: BookingCalendarEvent[], calendarName: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//RentTools//Booking Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeICalText(calendarName)}`,
    // Hint for subscribing clients; Google ignores it, Apple/Outlook honour it.
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${e.uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${e.startDate.replace(/-/g, "")}`,
      `DTEND;VALUE=DATE:${e.endDate.replace(/-/g, "")}`,
      `SUMMARY:${escapeICalText(e.summary)}`,
      ...(e.description ? [`DESCRIPTION:${escapeICalText(e.description)}`] : []),
      "TRANSP:OPAQUE",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldICalLine).join("\r\n") + "\r\n";
}

export async function generateBookingCalendar(propertyId: number): Promise<string | null> {
  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: { name: true },
  });
  if (!property) return null;

  const since = new Date();
  since.setUTCDate(since.getUTCDate() - HISTORY_DAYS);

  const [reservations, events] = await Promise.all([
    prisma.reservation.findMany({
      where: { propertyId, checkOut: { gte: since } },
      orderBy: { checkIn: "asc" },
      select: {
        id: true,
        name: true,
        checkIn: true,
        checkOut: true,
        platform: true,
        linkedEventUid: true,
        linkedEventPlatform: true,
        linkedEventRole: true,
        phone: true,
        bookedGuestCount: true,
        guests: { select: { fullName: true }, orderBy: { id: "asc" } },
      },
    }),
    prisma.calendarEvent.findMany({
      where: { propertyId, endDate: { gte: isoDate(since) } },
      select: { platform: true, uid: true, summary: true, description: true, startDate: true, endDate: true },
    }),
  ]);

  const items = buildBookingCalendarEvents(propertyId, reservations, events);
  return serializeBookingCalendar(items, `RentTools – ${property.name}`);
}
