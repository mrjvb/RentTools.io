import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ propertyFindUnique: vi.fn(), generateBookingCalendar: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { property: { findUnique: mocks.propertyFindUnique } } }));
vi.mock("@/lib/booking-calendar", () => ({ generateBookingCalendar: mocks.generateBookingCalendar }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => ({ ok: true }), clientIp: () => "127.0.0.1" }));

import { GET } from "./route";

const TOKEN = "A".repeat(28) + "b_-9"; // 32 base64url characters
const ICAL = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nSUMMARY:Zoë\r\nEND:VCALENDAR\r\n";

function call(segment: string) {
  return GET(new NextRequest(`http://localhost/api/calendar/bookings/${segment}`), {
    params: Promise.resolve({ token: segment }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.propertyFindUnique.mockResolvedValue({ id: 12 });
  mocks.generateBookingCalendar.mockResolvedValue(ICAL);
});

describe("private booking calendar route", () => {
  it("serves the calendar for a valid token with a UTF-8 byte length", async () => {
    const res = await call(`${TOKEN}.ics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
    expect(Number(res.headers.get("Content-Length"))).toBe(Buffer.byteLength(ICAL, "utf8"));
    expect(mocks.propertyFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { calendarShareToken: TOKEN } }));
    expect(mocks.generateBookingCalendar).toHaveBeenCalledWith(12);
  });

  it("returns 404 for an unknown token", async () => {
    mocks.propertyFindUnique.mockResolvedValue(null);
    const res = await call(`${TOKEN}.ics`);
    expect(res.status).toBe(404);
    expect(mocks.generateBookingCalendar).not.toHaveBeenCalled();
  });

  it("rejects malformed tokens without a database lookup", async () => {
    for (const bad of ["short.ics", "12", `${TOKEN}x.ics`, "../../etc.ics"]) {
      const res = await call(bad);
      expect(res.status).toBe(404);
    }
    expect(mocks.propertyFindUnique).not.toHaveBeenCalled();
  });
});
