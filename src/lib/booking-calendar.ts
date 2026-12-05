import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { PLATFORM_PRESETS } from "@/lib/platforms";
import { isPlatformAvailabilityBlock } from "@/lib/calendar-event-kind";
import { addDays } from "@/lib/ical";
import { computeCalendarDays } from "@/components/calendar/calendar-days";
import type { Reservation } from "@/lib/types";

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
  /** RFC 5545 CATEGORIES; Outlook and some others colour events by it. */
  category?: "Booking" | "Cleaning";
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
      category: "Booking",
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
      category: "Booking",
    });
  }

  return out
    .filter((e) => e.endDate > e.startDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.summary.localeCompare(b.summary));
}

type CleaningKind = "manual" | "potential" | "buffer" | "checkout";

const CLEANING_SUMMARY: Record<CleaningKind, string> = {
  buffer: "🧹 Cleaning",
  checkout: "🧹 Cleaning (checkout day)",
  potential: "🧹 Cleaning? (potential)",
  manual: "🧹 Cleaning (manual)",
};

const CLEANING_EXPLANATION: Record<CleaningKind, string> = {
  buffer: "Automatic cleaning day: RentTools keeps this day free around a booking (cleaning buffer from your calendar settings).",
  checkout: "Cleaning on the checkout day: no buffer days are set, so the cleaning happens on the day the guest leaves.",
  potential: "Potential cleaning: the cleaning can happen on this day or earlier in the free gap before the next check-in.",
  manual: "Cleaning you scheduled manually in RentTools.",
};

export interface CleaningInput {
  minNights: number;
  bookingWindow: number;
  cleaningEnabled: boolean;
  links: Array<{ bufferBefore: number; bufferAfter: number }>;
  overrides: Array<{ date: string; type: string; note: string }>;
}

/**
 * Cleaning days, classified by the same computeCalendarDays the dashboard
 * calendar uses, so the subscribed calendar shows exactly the cleaning chips
 * the host sees in RentTools. Consecutive days of one kind become one event.
 */
export function buildCleaningEvents(
  propertyId: number,
  settings: CleaningInput,
  reservations: ReservationRow[],
  events: EventRow[],
): BookingCalendarEvent[] {
  if (!settings.cleaningEnabled) return [];

  const calendarReservations: Reservation[] = reservations.map((r) => ({
    id: r.id,
    name: r.name,
    checkIn: r.checkIn.toISOString(),
    checkOut: r.checkOut.toISOString(),
    platform: r.platform || "airbnb",
    linkedEventUid: r.linkedEventUid,
    linkedEventPlatform: r.linkedEventPlatform,
    linkedEventRole: r.linkedEventRole === "claim" || r.linkedEventRole === "extension" ? r.linkedEventRole : null,
    propertyId,
    createdAt: r.checkIn.toISOString(),
  }));
  const open = new Set(settings.overrides.filter((o) => o.type === "open").map((o) => o.date));
  // Closed overrides are host blocks, not cleanings. The dashboard paints
  // them with the buffer colour; here they must not be called "Cleaning".
  const days = computeCalendarDays(
    {
      reservations: calendarReservations,
      minNights: settings.minNights,
      bookingWindow: settings.bookingWindow,
      cleaningEnabled: settings.cleaningEnabled,
    },
    events.map((e, i) => ({ id: i + 1, ...e })),
    settings.links,
    open,
    new Set(),
  );

  const manualNotes = new Map(
    settings.overrides.filter((o) => o.type === "cleaning").map((o) => [o.date, o.note.trim()]),
  );
  const kindByDate = new Map<string, CleaningKind>();
  const assign = (dates: Iterable<string>, kind: CleaningKind) => {
    for (const d of dates) if (!kindByDate.has(d)) kindByDate.set(d, kind);
  };
  assign(manualNotes.keys(), "manual");
  assign(days.potentialDates, "potential");
  assign(days.bufferDates, "buffer");
  assign(days.sameDayCleaningDates, "checkout");

  // Neighbouring stays, for "after X / before Y" context.
  const linked = new Set(
    reservations
      .filter((r) => r.linkedEventUid)
      .map((r) => `${r.linkedEventPlatform || r.platform || "airbnb"}\u001f${r.linkedEventUid}`),
  );
  const stays = [
    ...reservations.map((r) => ({
      label: `${r.name.trim() || "Reservation"} (${platformLabel(r.linkedEventRole === "extension" ? "direct" : r.platform)})`,
      start: isoDate(r.checkIn),
      end: isoDate(r.checkOut),
    })),
    ...events
      .filter((e) => !linked.has(`${e.platform}\u001f${e.uid}`) && !isPlatformAvailabilityBlock(e))
      .map((e) => ({ label: `${e.summary.trim() || "Reserved"} (${platformLabel(e.platform)})`, start: e.startDate, end: e.endDate })),
  ];

  const out: BookingCalendarEvent[] = [];
  const dates = [...kindByDate.keys()].sort();
  for (let i = 0; i < dates.length; ) {
    const kind = kindByDate.get(dates[i])!;
    const start = dates[i];
    let end = addDays(start, 1);
    i++;
    while (i < dates.length && dates[i] === end && kindByDate.get(dates[i]) === kind) {
      end = addDays(end, 1);
      i++;
    }

    const lines = [CLEANING_EXPLANATION[kind]];
    const prev = stays
      .filter((s) => s.end <= start)
      .sort((a, b) => b.end.localeCompare(a.end))[0];
    const next = stays
      .filter((s) => s.start >= start)
      .sort((a, b) => a.start.localeCompare(b.start))[0];
    if (prev) lines.push(`After: ${prev.label}, check-out ${prev.end}`);
    if (next) lines.push(`Before: ${next.label}, check-in ${next.start}`);
    if (kind === "manual") {
      const notes = new Set<string>();
      for (let d = start; d < end; d = addDays(d, 1)) {
        const note = manualNotes.get(d);
        if (note) notes.add(note);
      }
      if (notes.size > 0) lines.push(`Note: ${[...notes].join("; ")}`);
    }

    out.push({
      uid: eventUid("cleaning", propertyId, kind, start, end),
      summary: CLEANING_SUMMARY[kind],
      description: lines.join("\n"),
      startDate: start,
      endDate: end,
      category: "Cleaning",
    });
  }
  return out;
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
      ...(e.category ? [`CATEGORIES:${e.category}`] : []),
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
    select: { name: true, minNights: true, bookingWindow: true, cleaningEnabled: true },
  });
  if (!property) return null;

  const since = new Date();
  since.setUTCDate(since.getUTCDate() - HISTORY_DAYS);

  const [reservations, events, links, overrides] = await Promise.all([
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
    prisma.calendarLink.findMany({
      where: { propertyId },
      select: { bufferBefore: true, bufferAfter: true },
    }),
    prisma.dateOverride.findMany({
      where: { propertyId, date: { gte: isoDate(since) } },
      select: { date: true, type: true, note: true },
    }),
  ]);

  const items = [
    ...buildBookingCalendarEvents(propertyId, reservations, events),
    ...buildCleaningEvents(propertyId, { ...property, links, overrides }, reservations, events),
  ].sort((a, b) => a.startDate.localeCompare(b.startDate) || a.summary.localeCompare(b.summary));
  return serializeBookingCalendar(items, `RentTools – ${property.name}`);
}
