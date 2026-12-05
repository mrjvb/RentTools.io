import { useMemo } from "react";
import type { Property, CalendarLink, DateOverride, Reservation } from "@/lib/types";
import { toReservationDateInput } from "@/lib/reservation-dates";
import type { CalendarEvent, CalendarBar, ConflictInfo } from "./types";
import { computeCalendarDays, type LinkedReservation } from "./calendar-days";
import {
  calendarEventIdentity,
  linkedSourcePlatform,
  referencesSyncedEvent,
} from "./linked-bookings";

export interface CalendarData {
  airbnbDates: Set<string>;
  bookingDates: Set<string>;
  bufferDates: Set<string>;
  potentialDates: Set<string>;
  unbookableDates: Set<string>;
  sameDayCleaningDates: Set<string>;
  conflictDates: Set<string>;
  conflicts: ConflictInfo[];
  bars: CalendarBar[];
  openOverrides: Set<string>;
  closedOverrides: Set<string>;
  /** Dates where the host has manually scheduled a cleaning. Behaves
   *  like a closed override (no bookings) but renders a distinct
   *  "Manual cleaning" chip so the host can tell their own scheduled
   *  cleanings apart from generic blocks or auto-detected buffers. */
  cleaningOverrides: Set<string>;
  dateToReservation: Map<string, Reservation>;
}

export function useCalendarData(
  property: Property,
  syncedEvents: CalendarEvent[],
  links: CalendarLink[],
  overrides: DateOverride[]
): CalendarData {
  const { openOverrides, closedOverrides, cleaningOverrides } = useMemo(() => {
    const open = new Set<string>();
    const closed = new Set<string>();
    const cleaning = new Set<string>();
    for (const o of overrides) {
      if (o.type === "open") open.add(o.date);
      else if (o.type === "closed") closed.add(o.date);
      else if (o.type === "cleaning") cleaning.add(o.date);
    }
    return { openOverrides: open, closedOverrides: closed, cleaningOverrides: cleaning };
  }, [overrides]);

  const computed = useMemo(
    () => computeCalendarDays(
      {
        reservations: property.reservations,
        minNights: property.minNights,
        bookingWindow: property.bookingWindow,
        cleaningEnabled: property.cleaningEnabled,
      },
      syncedEvents,
      links,
      openOverrides,
      closedOverrides,
    ),
    [syncedEvents, property.reservations, links, property.minNights, property.bookingWindow, property.cleaningEnabled, openOverrides, closedOverrides],
  );

  const bars = useMemo(() => {
    const result: CalendarBar[] = [];
    const processed = new Set<string>();

    const allStarts = Array.from(computed.dateToEvent.keys()).sort();

    for (const start of allStarts) {
      if (processed.has(start)) continue;
      const ev = computed.dateToEvent.get(start)!;
      processed.add(start);

      let label = ev.name;
      let resId = ev.reservationId;
      const matchingResForExt = (
        resId ? property.reservations.find(r => r.id === resId) : undefined
      ) as LinkedReservation | undefined;
      // Hatched "manual extension" styling — a reservation the host
      // created via "Add 1 night before/after" that ABUTS an iCal
      // booking for the same guest (vs a "claim", which OVERLAPS an
      // iCal event and just names it).
      //
      // The old test was `!!res.linkedEventUid && !ev.eventUid`. That
      // was load-order-dependent: while the iCal feed was still
      // fetching, the reservation hadn't merged with its event yet,
      // so `!ev.eventUid` was true and EVERY linked reservation
      // flickered striped → solid as events arrived. Worse, when a
      // platform rotated an event's UID (Booking.com regenerates the
      // UID of "CLOSED - Not available" blocks), the reservation's
      // linkedEventUid became a dangling reference and the bar stayed
      // striped forever — the Victoriya Tarakanova symptom.
      //
      // New rows carry an explicit role, so Direct styling is stable even
      // while the source feed is loading. For legacy rows, infer the role
      // only after finding the exact source platform + UID and confirming
      // that the two ranges do not overlap.
      let isExtension = ev.linkedEventRole === "extension";
      const extLinkedUid = matchingResForExt?.linkedEventUid;
      if (!isExtension && extLinkedUid && !matchingResForExt?.linkedEventRole) {
        const sourcePlatform = linkedSourcePlatform(matchingResForExt);
        const linkedEv = syncedEvents.find(
          (e) => e.platform === sourcePlatform && e.uid === extLinkedUid,
        );
        if (linkedEv) {
          const rStart = toReservationDateInput(matchingResForExt!.checkIn);
          const rEnd = toReservationDateInput(matchingResForExt!.checkOut);
          const overlapsLinked =
            linkedEv.startDate < rEnd && linkedEv.endDate > rStart;
          isExtension = !overlapsLinked;
        }
      }

      // Generic-iCal-summary detection. Different platforms send
      // different "this is a block, not a guest name" strings:
      //   Airbnb        — "Reserved", "Not available", "Blocked"
      //   Booking.com   — "CLOSED - Not available"
      //   Trip.com/Ctrip — "RoomStatus Fully booked"
      //   Agoda         — often empty summary or "Booked"
      // Substring match covers all of them (lowercase compare so we
      // don't have to enumerate capitalisation variants).
      const labelLower = label.toLowerCase();
      const isGenericSummary =
        !label ||
        labelLower.includes("reserved") ||
        labelLower.includes("closed") ||
        labelLower.includes("not available") ||
        labelLower.includes("blocked") ||
        labelLower.includes("fully booked") ||
        labelLower.includes("roomstatus") ||
        labelLower === "booked";
      if (isGenericSummary) {
        const matchingRes = property.reservations.find(rawReservation => {
          const r = rawReservation as LinkedReservation;
          const rStart = toReservationDateInput(r.checkIn);
          const rEnd = toReservationDateInput(r.checkOut);
          if (!(rStart < ev.endDate && rEnd > ev.startDate)) return false;
          if (r.linkedEventUid) {
            return (
              r.linkedEventRole !== "extension" &&
              linkedSourcePlatform(r) === ev.platform &&
              r.linkedEventUid === ev.eventUid
            );
          }
          return r.platform === ev.platform;
        });
        if (matchingRes) {
          label = matchingRes.name;
          resId = matchingRes.id;
        } else {
          // Fall back to the platform brand — "Airbnb", "Booking",
          // "Trip.com", "Agoda", etc. Hardcoded brand names where
          // there's a canonical capitalisation; capitalize-first
          // for anything else. Previously this was hardcoded to
          // "Airbnb" vs "Booking" only, so Trip.com and Agoda bars
          // fell through to "Booking" (wrong) when their summary
          // matched the substring filter.
          const brandLabels: Record<string, string> = {
            airbnb: "Airbnb",
            booking: "Booking",
            vrbo: "Vrbo",
            "trip-com": "Trip.com",
            agoda: "Agoda",
            expedia: "Expedia",
            hostaway: "Hostaway",
            lodgify: "Lodgify",
          };
          label = brandLabels[ev.platform] ?? (
            ev.platform
              ? ev.platform.charAt(0).toUpperCase() + ev.platform.slice(1)
              : "Booked"
          );
        }
      }

      result.push({
        startDate: ev.startDate,
        endDate: ev.endDate,
        name: label,
        platform: ev.platform,
        reservationId: resId,
        eventUid: ev.eventUid,
        linkedEventUid: ev.linkedEventUid,
        linkedEventPlatform: ev.linkedEventPlatform,
        linkedEventRole: ev.linkedEventRole,
        isExtension,
        isAvailabilityBlock: !!ev.isAvailabilityBlock && !resId,
        conflictDates: ev.conflictDates ?? [],
      });
    }

    const linkedSources = new Set<string>();
    for (const reservation of property.reservations) {
      const platform = linkedSourcePlatform(reservation);
      if (platform && reservation.linkedEventUid) {
        linkedSources.add(calendarEventIdentity(platform, reservation.linkedEventUid));
      }
    }
    const hasLinkedSource = (bar: CalendarBar) => !!bar.eventUid &&
      linkedSources.has(calendarEventIdentity(bar.platform, bar.eventUid));
    const hasManagedIdentity = (bar: CalendarBar) => !!bar.reservationId || hasLinkedSource(bar);
    const hasDifferentClaimSource = (claim: CalendarBar, source: CalendarBar) =>
      claim.linkedEventRole === "claim" && !!claim.linkedEventUid &&
      !!source.eventUid && !referencesSyncedEvent(claim, source);

    const deduped: CalendarBar[] = [];
    for (const bar of result) {
      const existing = deduped.find(
        b => b.platform === bar.platform && b.startDate < bar.endDate && b.endDate > bar.startDate &&
          b.isAvailabilityBlock === bar.isAvailabilityBlock &&
          !(b.reservationId && bar.reservationId && b.reservationId !== bar.reservationId) &&
          !(b.eventUid && bar.eventUid && b.eventUid !== bar.eventUid && hasManagedIdentity(b) && hasManagedIdentity(bar)) &&
          // Matching dates alone cannot reassign a stale claim to a new UID.
          !hasDifferentClaimSource(b, bar) && !hasDifferentClaimSource(bar, b)
      );
      if (existing) {
        existing.conflictDates = [...new Set([...(existing.conflictDates ?? []), ...(bar.conflictDates ?? [])])].sort();
        if (bar.startDate < existing.startDate) existing.startDate = bar.startDate;
        if (bar.endDate > existing.endDate) existing.endDate = bar.endDate;
        if (bar.reservationId && !existing.reservationId) {
          existing.name = bar.name;
          existing.reservationId = bar.reservationId;
          // The displayed guest and source UID must refer to the same
          // reservation, even when a generic overlapping block came first.
          existing.eventUid = bar.eventUid;
        }
        if (bar.eventUid && !existing.reservationId && (!existing.eventUid || (hasLinkedSource(bar) && !hasLinkedSource(existing)))) {
          existing.eventUid = bar.eventUid;
        }
        if (bar.linkedEventUid && !existing.linkedEventUid) {
          existing.linkedEventUid = bar.linkedEventUid;
          existing.linkedEventPlatform = bar.linkedEventPlatform;
          existing.linkedEventRole = bar.linkedEventRole;
        }
      } else {
        deduped.push({ ...bar });
      }
    }

    // Pair linked bars: a manual reservation that has linkedEventUid
    // pointing to an iCal event becomes a separate bar (no overlap), so
    // here we cross-reference to mark which side of each abuts a
    // linked partner. The renderer uses these flags to drop the inner
    // rounding + 2 px gap between the pair so it reads as one stay.
    const eventUidToBar = new Map<string, CalendarBar>();
    for (const bar of deduped) {
      if (bar.eventUid) {
        eventUidToBar.set(calendarEventIdentity(bar.platform, bar.eventUid), bar);
      }
    }
    for (const bar of deduped) {
      if (!bar.isExtension || !bar.linkedEventUid) continue;
      const sourcePlatform = linkedSourcePlatform(bar);
      if (!sourcePlatform) continue;
      const partner = eventUidToBar.get(
        calendarEventIdentity(sourcePlatform, bar.linkedEventUid),
      );
      if (!partner || partner === bar) continue;
      if (bar.endDate === partner.startDate) {
        // bar abuts before partner
        bar.linkedAfter = true;
        partner.linkedBefore = true;
      } else if (bar.startDate === partner.endDate) {
        // bar abuts after partner
        bar.linkedBefore = true;
        partner.linkedAfter = true;
      }
    }

    // Vertical stacking — interval-graph coloring. When two bars cover
    // the same date (different platforms — see the bar dedup above
    // which only merges same-platform overlap), they need to render at
    // different Y positions in the calendar cell or the second one is
    // invisible (covered by the first). Without this pass every bar
    // landed at the same top-7 sm:top-9 offset and a cross-platform
    // overlap like Booking + Trip.com mid-stay only showed Booking;
    // surfaced via in-product feedback from a multi-platform host.
    //
    // Greedy assignment: sort by startDate, then for each bar pick the
    // lowest row index where the previously-assigned bar in that row
    // has already ended (endDate < this bar's startDate). New row only
    // when no existing row is free.
    //
    // Linked pairs (manual extension before/after an iCal event) MUST
    // share a row index so the visual continuation stays on one
    // horizontal line. We handle that by treating already-paired bars
    // as a unit when assigning — the second bar in the pair inherits
    // the first's rowIdx instead of being checked independently.
    const sortedForRows = [...deduped].sort((a, b) => {
      // Sort by startDate first; on ties, by endDate descending so
      // longer bars get the top row (cosmetic — keeps the primary
      // booking visible at the natural Y on overlap cells).
      const c1 = a.startDate.localeCompare(b.startDate);
      if (c1 !== 0) return c1;
      return b.endDate.localeCompare(a.endDate);
    });
    const rowEnds: string[] = []; // endDate of the latest bar in each row
    const assigned = new Map<CalendarBar, number>();
    for (const bar of sortedForRows) {
      // Linked-partner: inherit row from the partner that's already
      // been assigned (the earlier-starting one of the pair).
      let inheritedIdx: number | undefined;
      if (bar.isExtension && bar.linkedEventUid) {
        for (const other of sortedForRows) {
          if (other === bar) continue;
          if (referencesSyncedEvent(bar, other) && assigned.has(other)) {
            inheritedIdx = assigned.get(other);
            break;
          }
        }
      }
      let idx: number;
      if (inheritedIdx !== undefined) {
        idx = inheritedIdx;
        // Extend the row's tracked endDate so subsequent bars know
        // this row is now occupied through bar.endDate.
        if (rowEnds[idx] === undefined || rowEnds[idx] < bar.endDate) {
          rowEnds[idx] = bar.endDate;
        }
      } else {
        // Find the first row whose latest bar's endDate is <= this
        // bar's startDate. The <= (not strict <) is deliberate: a
        // booking that ends on day X (checkout, guest leaves morning
        // of X) and a booking that starts on day X (checkin, guest
        // arrives afternoon of X) are a turnover, not a conflict —
        // the calendar already handles them visually via per-cell
        // checkInPct / checkOutPct timing so they meet in the middle
        // of the cell without overlap. Using strict `<` here would
        // force the second booking into row 1, expanding the entire
        // week's cell height even though there's no real double-
        // booking. Strict `<` belongs in conflict detection (the
        // conflictSet at L173+, which already uses `<`); the row
        // assignment is about visual stacking.
        idx = rowEnds.findIndex((end) => end <= bar.startDate);
        if (idx === -1) {
          idx = rowEnds.length;
          rowEnds.push(bar.endDate);
        } else {
          rowEnds[idx] = bar.endDate;
        }
      }
      assigned.set(bar, idx);
      bar.rowIdx = idx;
    }

    return deduped;
    // syncedEvents is in the deps because the isExtension check reads
    // it directly (to confirm a reservation's linked event exists);
    // computed.dateToEvent already derives from it, but listing it
    // explicitly keeps the memo correct if that ever changes.
  }, [computed.dateToEvent, property.reservations, syncedEvents]);

  // RT-25.3 — when the toggle is off, suppress manual cleaning chips
  // too so the calendar reads as "bookings only". Data is preserved
  // (cleaningOverrides survive in the date-overrides table); the chips
  // come back when the toggle is flipped on.
  const visibleCleaningOverrides =
    property.cleaningEnabled === false ? new Set<string>() : cleaningOverrides;

  return {
    airbnbDates: computed.airbnbDates,
    bookingDates: computed.bookingDates,
    bufferDates: computed.bufferDates,
    potentialDates: computed.potentialDates,
    unbookableDates: computed.unbookableDates,
    sameDayCleaningDates: computed.sameDayCleaningDates,
    cleaningOverrides: visibleCleaningOverrides,
    conflictDates: computed.conflictDates,
    conflicts: computed.conflicts,
    bars,
    openOverrides,
    closedOverrides,
    dateToReservation: computed.dateToReservation,
  };
}
