import type { Property, CalendarLink, Reservation } from "@/lib/types";
import { bookingWindowCutoff } from "@/lib/types";
import { addDaysStr } from "./utils";
import { toReservationDateInput } from "@/lib/reservation-dates";
import { isPlatformAvailabilityBlock } from "@/lib/calendar-event-kind";
import { calendarConflicts } from "./calendar-conflicts";
import type { CalendarEvent, ConflictInfo } from "./types";
import { linkedSourcePlatform } from "./linked-bookings";

/**
 * Pure (React-free) day classification behind the property calendar:
 * booked days, automatic cleaning buffers, same-day and potential cleanings,
 * unbookable gaps and conflicts. Shared by useCalendarData (dashboard) and
 * the private booking calendar feed (server) so both always agree.
 */

export type LinkedReservation = Property["reservations"][number] & {
  linkedEventPlatform?: string | null;
  linkedEventRole?: "claim" | "extension" | null;
};

export interface CalendarEntry {
  name: string;
  platform: string;
  startDate: string;
  endDate: string;
  reservationId?: number;
  eventUid?: string;
  linkedEventUid?: string;
  linkedEventPlatform?: string;
  linkedEventRole?: "claim" | "extension";
  isAvailabilityBlock?: boolean;
  conflictDates?: string[];
}

export type CalendarDaysProperty = Pick<Property, "minNights" | "bookingWindow" | "cleaningEnabled"> & {
  reservations: Reservation[];
};

export interface CalendarDays {
  airbnbDates: Set<string>;
  bookingDates: Set<string>;
  bufferDates: Set<string>;
  potentialDates: Set<string>;
  unbookableDates: Set<string>;
  sameDayCleaningDates: Set<string>;
  conflictDates: Set<string>;
  dateToEvent: Map<string, CalendarEntry>;
  dateToReservation: Map<string, Reservation>;
  conflicts: ConflictInfo[];
}

export function computeCalendarDays(
  property: CalendarDaysProperty,
  syncedEvents: CalendarEvent[],
  links: Array<Pick<CalendarLink, "bufferBefore" | "bufferAfter">>,
  openOverrides: Set<string>,
  closedOverrides: Set<string>,
): CalendarDays {
    const airbnb = new Set<string>();
    const booking = new Set<string>();
    const buffer = new Set<string>();
    const sameDayCleaning = new Set<string>();
    const potential = new Set<string>();
    const unbookable = new Set<string>();
    const evMap = new Map<string, CalendarEntry>();
    const resMap = new Map<string, Reservation>();
    const allBooked = new Set<string>();

    const allBookings: { start: string; end: string; platform: string; name: string }[] = [];
    const cutoff = bookingWindowCutoff(property.bookingWindow || 365);

    for (const ev of syncedEvents) {
      if (ev.startDate >= cutoff) continue;
      const platform = ev.platform;
      const dates = platform === "airbnb" ? airbnb : booking;
      let d = ev.startDate;
      while (d <= ev.endDate) {
        dates.add(d);
        allBooked.add(d);
        d = addDaysStr(d, 1);
      }
      // Keep every source event, including same-platform events sharing
      // a check-in date. Otherwise a shorter block arriving first can
      // hide the later checkout of the real booking. The bars pass below
      // unions overlapping ranges without discarding their booked days.
      const evKey = `${ev.startDate}|${platform}|event:${ev.uid}`;
      if (!evMap.has(evKey)) {
        evMap.set(evKey, {
          name: ev.summary || "Reserved",
          platform,
          startDate: ev.startDate,
          endDate: ev.endDate,
          eventUid: ev.uid,
          isAvailabilityBlock: isPlatformAvailabilityBlock(ev),
        });
      }
      const isAirbnbBlock = isPlatformAvailabilityBlock(ev);
      if (!isAirbnbBlock) {
        allBookings.push({ start: ev.startDate, end: ev.endDate, platform, name: ev.summary });
      }
    }

    for (const rawReservation of property.reservations) {
      const res = rawReservation as LinkedReservation;
      const start = toReservationDateInput(res.checkIn);
      const end = toReservationDateInput(res.checkOut);
      const platform = res.platform || "airbnb";

      let matchingEventStart: string | null = null;
      const explicitSourcePlatform = linkedSourcePlatform(res);
      for (const [evStart, ev] of evMap) {
        // Only synced entries can be claim/source partners. Standalone
        // reservations are also accumulated in evMap later in this loop;
        // never infer a relationship against one of those.
        if (!ev.eventUid) continue;
        const overlapsReservation = ev.startDate < end && ev.endDate > start;
        if (!overlapsReservation) continue;

        if (res.linkedEventUid) {
          // Explicit links are exact (platform + UID). An extension role
          // must remain its own Direct segment even if malformed legacy
          // dates happen to overlap the source.
          if (res.linkedEventRole === "extension") continue;
          if (
            explicitSourcePlatform === ev.platform &&
            res.linkedEventUid === ev.eventUid
          ) {
            matchingEventStart = evStart;
            break;
          }
          continue;
        }

        // Legacy claims predate linkedEventUid. Preserve the old
        // same-platform overlap inference only for those unlinked rows.
        if (ev.platform === platform) {
          matchingEventStart = evStart;
          break;
        }
      }

      if (matchingEventStart) {
        const ev = evMap.get(matchingEventStart)!;
        // Was this Reservation attached to an airbnb host-block event
        // (Airbnb (Not available) / Blocked)? Those events get
        // filtered out of allBookings up in the syncedEvents loop
        // because most of the time they're pure host blocks (no real
        // guest, no buffer needed). But when the user has named the
        // block via the bar-claim popover and a real Reservation is
        // attached to it, the dates DO represent a real stay and have
        // to participate in the cleaning-gap math — otherwise the
        // gap detection sees a phantom hole between the previous and
        // next stays and surfaces "Cleaning?" on the next checkin.
        const matchedAirbnbBlock = !!ev.isAvailabilityBlock;
        // UNION of event dates and reservation dates for both the bar
        // and the blocked-day accumulators. A host who claims a bar and
        // then edits its dates (typical when a platform's iCal truncates
        // the true booking range — Booking.com is known to drop the
        // first day or two of a booking when there's an adjacent
        // imported CLOSED block) becomes the authoritative source for
        // the extended range. Any day the host says is booked gets
        // added to allBooked / airbnb / booking sets so the buffer, gap
        // detection, and calendar shading all reflect the host's
        // corrected range. Narrower reservations still surface the
        // platform's blocked days (event dates dominate) so nothing
        // silently un-blocks.
        const unionStart = ev.startDate < start ? ev.startDate : start;
        const unionEnd = ev.endDate > end ? ev.endDate : end;
        evMap.set(matchingEventStart, {
          ...ev,
          name: res.name,
          reservationId: res.id,
          startDate: unionStart,
          endDate: unionEnd,
          isAvailabilityBlock: false,
        });
        let d = unionStart;
        while (d <= unionEnd) {
          resMap.set(d, res);
          d = addDaysStr(d, 1);
        }
        // Add host-supplied extension days to the platform's own blocked
        // sets so the calendar treats them as booked, not free. Event
        // days are already in these sets from the syncedEvents loop
        // above; Set.add() is idempotent so double-adds are harmless.
        const platformDates = ev.platform === "airbnb" ? airbnb : ev.platform === "booking" ? booking : airbnb;
        let bd = unionStart;
        while (bd <= unionEnd) {
          platformDates.add(bd);
          allBooked.add(bd);
          bd = addDaysStr(bd, 1);
        }
        if (matchedAirbnbBlock) {
          allBookings.push({ start: unionStart, end: unionEnd, platform, name: res.name });
        }
      } else {
        const dates = platform === "airbnb" ? airbnb : platform === "booking" ? booking : airbnb;
        let d = start;
        while (d <= end) {
          dates.add(d);
          allBooked.add(d);
          resMap.set(d, res);
          d = addDaysStr(d, 1);
        }
        evMap.set(`${start}|${platform}|reservation:${res.id}`, {
          name: res.name,
          platform,
          startDate: start,
          endDate: end,
          reservationId: res.id,
          isAvailabilityBlock: false,
          // Carry linkedEventUid through so the bars step can pair this
          // standalone reservation with the iCal event it extends. Set
          // when the user used "Extend booking" / "Add as extension"
          // in the popover.
          linkedEventUid: res.linkedEventUid ?? undefined,
          linkedEventPlatform: res.linkedEventPlatform ?? undefined,
          linkedEventRole: res.linkedEventRole ?? undefined,
        });
        allBookings.push({ start, end, platform, name: res.name });
      }
    }

    const { conflicts: conflictList, dates: conflictSet, datesByEntry } = calendarConflicts(evMap.values());
    for (const entry of evMap.values()) {
      entry.conflictDates = [...(datesByEntry.get(entry) ?? [])].sort();
    }

    // RT-25.3 — when the per-property cleaning master toggle is off,
    // skip all cleaning-derived computations (buffer, potential,
    // sameDayCleaning, unbookable). Conflict detection above and the
    // bars step below still run. linkedBoundaryDates / closedOverrides
    // / openOverrides only feed cleaning math, so we early-return
    // before any of that runs.
    if (property.cleaningEnabled === false) {
      return {
        airbnbDates: airbnb,
        bookingDates: booking,
        bufferDates: buffer,
        potentialDates: potential,
        unbookableDates: unbookable,
        sameDayCleaningDates: sameDayCleaning,
        conflictDates: conflictSet,
        dateToEvent: evMap,
        dateToReservation: resMap,
        conflicts: conflictList,
      };
    }

    allBookings.sort((a, b) => a.start.localeCompare(b.start));
    const dedupedBookings: typeof allBookings = [];
    for (const b of allBookings) {
      const last = dedupedBookings[dedupedBookings.length - 1];
      if (last && b.start < last.end) {
        if (b.end > last.end) last.end = b.end;
      } else {
        dedupedBookings.push({ ...b });
      }
    }

    const minStay = property.minNights || 3;
    const skipBeforeFor = new Set<number>();
    const maxBefore = Math.max(0, ...links.map(l => l.bufferBefore));
    const maxAfter = Math.max(0, ...links.map(l => l.bufferAfter));

    for (let bi = 0; bi < dedupedBookings.length - 1; bi++) {
      const b = dedupedBookings[bi];
      const next = dedupedBookings[bi + 1];

      const gapStart = addDaysStr(b.end, 1);
      const gapDays = Math.max(0, Math.ceil(
        (new Date(next.start + "T12:00:00Z").getTime() - new Date(gapStart + "T12:00:00Z").getTime()) / (1000 * 60 * 60 * 24)
      ));
      const neededForBooking = maxAfter + minStay + maxBefore;

      if (gapDays < neededForBooking) {
        skipBeforeFor.add(bi + 1);
      }
    }

    for (let bi = 0; bi < dedupedBookings.length; bi++) {
      const b = dedupedBookings[bi];
      const prev = bi > 0 ? dedupedBookings[bi - 1] : null;
      const next = dedupedBookings[bi + 1];

      if (skipBeforeFor.has(bi)) {
        // gap too small
      } else if (bi === 0 || !prev) {
        for (let i = 1; i <= maxBefore; i++) {
          const d = addDaysStr(b.start, -i);
          if (!allBooked.has(d)) buffer.add(d);
        }
      } else {
        const gapStart = addDaysStr(prev.end, 1);
        let gapHasBooking = false;
        let d = addDaysStr(gapStart, maxAfter);
        while (d < addDaysStr(b.start, -maxBefore)) {
          if (allBooked.has(d)) { gapHasBooking = true; break; }
          d = addDaysStr(d, 1);
        }

        if (gapHasBooking) {
          for (let i = 1; i <= maxBefore; i++) {
            const dd = addDaysStr(b.start, -i);
            if (!allBooked.has(dd)) buffer.add(dd);
          }
        } else {
          for (let i = 1; i <= maxBefore; i++) {
            const dd = addDaysStr(b.start, -i);
            if (!allBooked.has(dd)) potential.add(dd);
          }
        }
      }

      for (let i = 1; i <= maxAfter; i++) {
        const d = addDaysStr(b.end, i);
        if (!allBooked.has(d)) buffer.add(d);
      }

      if (next && skipBeforeFor.has(bi + 1)) {
        const cleanEnd = addDaysStr(b.end, maxAfter + 1);
        let d = cleanEnd;
        while (d < next.start) {
          if (!allBooked.has(d) && !buffer.has(d)) unbookable.add(d);
          d = addDaysStr(d, 1);
        }
      }
    }

    // Linked-extension boundary dates: when a manual reservation has
    // linkedEventUid pointing to an adjacent iCal event, the boundary
    // day between them is for the SAME guest, so it must NOT show a
    // "needs cleaning" chip — the cleaning warning is only valid for
    // turnovers between different guests.
    const linkedBoundaryDates = new Set<string>();
    for (const rawReservation of property.reservations) {
      const res = rawReservation as LinkedReservation;
      // A source can shrink beside a different guest's existing claim. Its
      // durable role must not turn that claim into a cleaning-free extension.
      if (!res.linkedEventUid || res.linkedEventRole === "claim") continue;
      const sourcePlatform = linkedSourcePlatform(res);
      const ev = syncedEvents.find(
        (e) =>
          e.platform === sourcePlatform &&
          e.uid === res.linkedEventUid,
      );
      if (!ev) continue;
      const resStart = toReservationDateInput(res.checkIn);
      const resEnd = toReservationDateInput(res.checkOut);
      // If the reservation's range overlaps the event's range it's a
      // "claim" of the event itself — the boundary is implicit and
      // there is no transition day to suppress.
      if (resStart < ev.endDate && resEnd > ev.startDate) continue;
      // Adjacent extensions abut at exactly one date.
      if (resEnd === ev.startDate) linkedBoundaryDates.add(resEnd);
      else if (resStart === ev.endDate) linkedBoundaryDates.add(resStart);
    }

    if (maxBefore === 0 && maxAfter === 0) {
      // Pre-compute: dates that are abutted on the START side by an
      // airbnb host-block (an "Airbnb (Not available)" / "Blocked"
      // event whose endDate equals this date). When such a block sits
      // immediately before a Reserved event, it visually owns the
      // prep slot — there's no real free-floating gap that the
      // cleaning could happen anywhere in. Without this guard,
      // Квартира 68 May 3 (Iain checks in immediately after the
      // May 1-3 host block) reads as dashed "Cleaning?" because the
      // algorithm sees a 13-day gap back to the previous booking on
      // Apr 19, ignoring that 2 of those days are blocked.
      const datesAbuttedByAirbnbBlockEnd = new Set<string>();
      for (const ev of syncedEvents) {
        const isAirbnbBlock = isPlatformAvailabilityBlock(ev);
        if (isAirbnbBlock) datesAbuttedByAirbnbBlockEnd.add(ev.endDate);
      }

      for (let bi = 0; bi < dedupedBookings.length; bi++) {
        const b = dedupedBookings[bi];
        const next = dedupedBookings[bi + 1];
        // After-checkout: cleaning is implied for the same day the
        // guest leaves, so b.end is a definite same-day cleaning slot.
        if (!linkedBoundaryDates.has(b.end)) {
          sameDayCleaning.add(b.end);
        }

        if (next) {
          const gapStart = addDaysStr(b.end, 1);
          const gapDays = Math.max(0, Math.ceil(
            (new Date(next.start + "T12:00:00Z").getTime() - new Date(gapStart + "T12:00:00Z").getTime()) / (1000 * 60 * 60 * 24)
          ));
          // Pre-checkin slot. We only surface a "Cleaning?" chip on
          // next.start when there's actually flexibility — i.e.
          //
          //   * gapDays >= 1   (at least one full empty day between
          //                     the two stays — without this, a same
          //                     day turnover or a back-to-back day
          //                     would get marked potential too,
          //                     which the user explicitly flagged as
          //                     wrong: "May 14 has 2 bookings, 1
          //                     ends and 1 starts, system put
          //                     potential cleaning there not just
          //                     cleaning"); and
          //   * gapDays >= minStay  (gap is big enough that the
          //                          cleaner could've cleaned on
          //                          ANY day in it — for shorter
          //                          gaps the cleaning is implicitly
          //                          on b.end and next.start doesn't
          //                          add information).
          //
          // The first guard is the load-bearing one for the
          // user-reported bug: it prevents the same-day case from
          // getting marked potential even if minStay is 0 or 1.
          if (
            gapDays >= 1 &&
            gapDays >= minStay &&
            !linkedBoundaryDates.has(next.start) &&
            !datesAbuttedByAirbnbBlockEnd.has(next.start)
          ) {
            sameDayCleaning.add(next.start);
            potential.add(next.start);
          }
        }
      }
    }

    for (const d of openOverrides) {
      buffer.delete(d);
      potential.delete(d);
      unbookable.delete(d);
      sameDayCleaning.delete(d);
    }
    for (const d of closedOverrides) {
      if (!allBooked.has(d)) {
        buffer.add(d);
      }
    }
    // cleaningOverrides aren't pushed into `buffer` — they get their
    // own dedicated chip via the cleaningOverrides Set, so the host
    // can visually tell their own scheduled cleanings apart from auto
    // buffer days or generic blocks.

    return {
      airbnbDates: airbnb,
      bookingDates: booking,
      bufferDates: buffer,
      potentialDates: potential,
      unbookableDates: unbookable,
      sameDayCleaningDates: sameDayCleaning,
      conflictDates: conflictSet,
      dateToEvent: evMap,
      dateToReservation: resMap,
      conflicts: conflictList,
    };
}
