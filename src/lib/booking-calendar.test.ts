import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  buildBookingCalendarEvents,
  buildCleaningEvents,
  escapeICalText,
  foldICalLine,
  serializeBookingCalendar,
} from "@/lib/booking-calendar";
import { parseICal, unescapeICalText } from "@/lib/ical";

const reservation = (over: Partial<Parameters<typeof buildBookingCalendarEvents>[1][number]> = {}) => ({
  id: 7,
  name: "Jan de Vries",
  checkIn: new Date("2027-03-01T00:00:00Z"),
  checkOut: new Date("2027-03-05T00:00:00Z"),
  platform: "booking",
  linkedEventUid: null,
  linkedEventPlatform: null,
  linkedEventRole: null,
  phone: null,
  bookedGuestCount: null,
  guests: [],
  ...over,
});

const event = (over: Partial<Parameters<typeof buildBookingCalendarEvents>[2][number]> = {}) => ({
  platform: "airbnb",
  uid: "abc@airbnb.com",
  summary: "Reserved",
  description: "Reservation URL: https://www.airbnb.com/hosting/reservations/details/HM123\nPhone Number (Last 4 Digits): 1234",
  startDate: "2027-04-10",
  endDate: "2027-04-12",
  ...over,
});

describe("buildBookingCalendarEvents", () => {
  it("titles reservations with the guest name and channel and lists details", () => {
    const [e] = buildBookingCalendarEvents(1, [reservation({
      bookedGuestCount: 3,
      phone: "+31612345678",
      guests: [{ fullName: "Jan de Vries" }, { fullName: "Anna de Vries" }],
    })], []);
    expect(e.summary).toBe("Jan de Vries (Booking.com)");
    expect(e.startDate).toBe("2027-03-01");
    expect(e.endDate).toBe("2027-03-05");
    expect(e.description).toContain("Channel: Booking.com");
    expect(e.description).toContain("Guests: 3");
    expect(e.description).toContain("Phone: +31612345678");
    expect(e.description).toContain("Registered guests: Jan de Vries, Anna de Vries");
    expect(e.uid.startsWith("renttool-")).toBe(true);
  });

  it("shows unclaimed platform events with their own summary and description", () => {
    const [e] = buildBookingCalendarEvents(1, [], [event()]);
    expect(e.summary).toBe("Reserved (Airbnb)");
    expect(e.description).toContain("HM123");
  });

  it("shows a linked stay once, as the reservation, carrying the imported description", () => {
    const events = buildBookingCalendarEvents(1, [reservation({
      platform: "airbnb",
      linkedEventUid: "abc@airbnb.com",
      linkedEventPlatform: "airbnb",
      linkedEventRole: "claim",
      checkIn: new Date("2027-04-10T00:00:00Z"),
      checkOut: new Date("2027-04-12T00:00:00Z"),
    })], [event()]);
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe("Jan de Vries (Airbnb)");
    expect(events[0].description).toContain("HM123");
  });

  it("labels a direct extension of a platform stay as direct", () => {
    const [e] = buildBookingCalendarEvents(1, [reservation({
      platform: "airbnb",
      linkedEventUid: "abc@airbnb.com",
      linkedEventPlatform: "airbnb",
      linkedEventRole: "extension",
    })], [event()]);
    expect(e.summary).toBe("Jan de Vries (Direct)");
    expect(e.description).toContain("Extra nights added to the Airbnb stay");
  });

  it("keeps UIDs stable across runs", () => {
    const a = buildBookingCalendarEvents(1, [reservation()], [event()]);
    const b = buildBookingCalendarEvents(1, [reservation()], [event()]);
    expect(a.map((e) => e.uid)).toEqual(b.map((e) => e.uid));
  });
});

describe("serializeBookingCalendar", () => {
  it("escapes, folds and round-trips non-ASCII names and descriptions", () => {
    const longName = "Zoë Müller-Lüdenscheidt, Ørjan Ødegård; 李小龙 and family from Ĳsselmonde";
    const ical = serializeBookingCalendar([{
      uid: "renttool-booking-x@renttools",
      summary: `${longName} (Airbnb)`,
      description: "Line one\nLine two, with; punctuation \\ backslash",
      startDate: "2027-05-01",
      endDate: "2027-05-04",
    }], "RentTools – Huis aan Zee", new Date("2026-12-05T10:00:00Z"));

    for (const line of ical.split("\r\n")) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    }
    expect(ical.endsWith("END:VCALENDAR\r\n")).toBe(true);

    const [parsed] = parseICal(ical);
    expect(parsed.startDate).toBe("2027-05-01");
    expect(parsed.endDate).toBe("2027-05-04");
    expect(unescapeICalText(parsed.summary)).toBe(`${longName} (Airbnb)`);
    expect(parsed.description).toBe("Line one\nLine two, with; punctuation \\ backslash");
  });

  it("produces a valid calendar with no events", () => {
    const ical = serializeBookingCalendar([], "Empty");
    expect(parseICal(ical)).toEqual([]);
  });
});

describe("iCal text helpers", () => {
  it("escapes RFC 5545 TEXT specials", () => {
    expect(escapeICalText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
  });

  it("never splits a multi-byte character when folding", () => {
    const folded = foldICalLine("SUMMARY:" + "é".repeat(80));
    expect(folded.replace(/\r\n /g, "")).toBe("SUMMARY:" + "é".repeat(80));
    expect(folded).not.toContain("�");
  });
});

describe("buildCleaningEvents", () => {
  const settings = (over: Partial<Parameters<typeof buildCleaningEvents>[1]> = {}) => ({
    minNights: 2,
    bookingWindow: 40000, // fixtures sit far in the future
    cleaningEnabled: true,
    links: [{ bufferBefore: 1, bufferAfter: 1 }],
    overrides: [],
    ...over,
  });
  const stay = reservation({
    name: "Zoë Müller",
    checkIn: new Date("2099-03-10T00:00:00Z"),
    checkOut: new Date("2099-03-14T00:00:00Z"),
  });

  it("marks the automatic buffer days before and after a stay as cleaning", () => {
    const events = buildCleaningEvents(1, settings(), [stay], []);
    expect(events.map((e) => [e.startDate, e.endDate, e.summary])).toEqual([
      ["2099-03-09", "2099-03-10", "🧹 Cleaning"],
      ["2099-03-15", "2099-03-16", "🧹 Cleaning"],
    ]);
    expect(events.every((e) => e.category === "Cleaning" && e.uid.startsWith("renttool-"))).toBe(true);
    expect(events[0].description).toContain("Before: Zoë Müller (Booking.com), check-in 2099-03-10");
    expect(events[1].description).toContain("After: Zoë Müller (Booking.com), check-out 2099-03-14");
  });

  it("merges consecutive buffer days into one event", () => {
    const events = buildCleaningEvents(1, settings({ links: [{ bufferBefore: 0, bufferAfter: 2 }] }), [stay], []);
    expect(events.map((e) => [e.startDate, e.endDate])).toEqual([["2099-03-15", "2099-03-17"]]);
  });

  it("uses the largest buffer across connected platforms, like the dashboard", () => {
    const events = buildCleaningEvents(1, settings({
      links: [{ bufferBefore: 0, bufferAfter: 1 }, { bufferBefore: 2, bufferAfter: 0 }],
    }), [stay], []);
    expect(events.map((e) => [e.startDate, e.endDate])).toEqual([
      ["2099-03-08", "2099-03-10"],
      ["2099-03-15", "2099-03-16"],
    ]);
  });

  it("marks the checkout day when no buffer days are configured", () => {
    const events = buildCleaningEvents(1, settings({ links: [{ bufferBefore: 0, bufferAfter: 0 }] }), [stay], []);
    expect(events.map((e) => [e.startDate, e.summary])).toEqual([["2099-03-14", "🧹 Cleaning (checkout day)"]]);
  });

  it("includes imported platform stays", () => {
    const events = buildCleaningEvents(1, settings({ links: [{ bufferBefore: 0, bufferAfter: 1 }] }), [], [
      event({ startDate: "2099-05-01", endDate: "2099-05-03" }),
    ]);
    expect(events.map((e) => e.startDate)).toEqual(["2099-05-04"]);
    expect(events[0].description).toContain("After: Reserved (Airbnb), check-out 2099-05-03");
  });

  it("shows manual cleanings with their note, and never labels a closed block as cleaning", () => {
    const events = buildCleaningEvents(1, settings({
      links: [],
      overrides: [
        { date: "2099-06-01", type: "cleaning", note: "Deep clean + windows" },
        { date: "2099-06-02", type: "cleaning", note: "" },
        { date: "2099-07-01", type: "closed", note: "Owner stay" },
      ],
    }), [], []);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ startDate: "2099-06-01", endDate: "2099-06-03", summary: "🧹 Cleaning (manual)" });
    expect(events[0].description).toContain("Note: Deep clean + windows");
  });

  it("drops cleaning days on dates the host force-opened", () => {
    const events = buildCleaningEvents(1, settings({
      overrides: [{ date: "2099-03-15", type: "open", note: "" }],
    }), [stay], []);
    expect(events.map((e) => e.startDate)).toEqual(["2099-03-09"]);
  });

  it("returns nothing when cleaning is switched off for the property", () => {
    expect(buildCleaningEvents(1, settings({
      cleaningEnabled: false,
      overrides: [{ date: "2099-06-01", type: "cleaning", note: "" }],
    }), [stay], [])).toEqual([]);
  });
});
