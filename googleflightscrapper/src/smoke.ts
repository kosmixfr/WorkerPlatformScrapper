/**
 * Essai sans la plateforme :
 *   bun run src/smoke.ts [ORIGINE DESTINATION AAAA-MM-JJ [RETOUR]]
 *   bun run src/smoke.ts ORIGINE DESTINATION AAAA-MM [JOURS_SEJOUR]
 *   bun run src/smoke.ts --airports REQUETE
 */

import { writeFileSync } from "node:fs";

import { addDays, todayIso } from "./dates";
import { getBookingOptions, getReturnFlights, searchAirports, searchFlights } from "./flights";
import { fetchMonthCalendar, type CalendarSource } from "./price-calendar";
import { GoogleFlightsSession } from "./session";
import type { Cabin } from "./url";

const args = process.argv.slice(2);
const session = new GoogleFlightsSession();

try {
  if (args[0] === "--airports") {
    const query = args.slice(1).join(" ") || "Paris";
    const t0 = Date.now();
    const locations = await searchAirports(session, query);
    console.log(`search_airports("${query}") → ${locations.length} résultats en ${Date.now() - t0} ms`);
    console.log(JSON.stringify(locations.slice(0, 5), null, 2));
    process.exitCode = locations.length ? 0 : 1;
  } else {
    const origin = args[0] ?? "CDG";
    const destination = args[1] ?? "JFK";
    const when = args[2] ?? addDays(todayIso(), 45);

    if (when.length === 7) {
      const tripDays = args[3] ? Number(args[3]) : undefined;
      const source = (process.env.CALENDAR_SOURCE as CalendarSource | undefined) ?? "auto";
      const t0 = Date.now();
      const result = await fetchMonthCalendar(session, {
        origin,
        destination,
        month: when,
        tripDays,
        source,
        currency: process.env.CURRENCY ?? "EUR",
      });
      console.log(
        `${result.origin.name} → ${result.destination.name} (${result.sourceUsed}, ${Date.now() - t0} ms)`,
      );
      console.log(result.calendar);
      console.log("Cheapest:", result.cheapestPrice, result.currency, result.cheapestDates);
      console.log("Failed dates:", result.failedDates);
      process.exitCode = result.days.length ? 0 : 1;
    } else {
      const returnDate = args[3] || null;
      const maxStops = process.env.MAX_STOPS ? Number(process.env.MAX_STOPS) : undefined;
      const video = process.env.VIDEO === "1";
      const t0 = Date.now();
      const result = await searchFlights(session, {
        origin,
        destination,
        departDate: when,
        returnDate,
        cabin: (process.env.CABIN as Cabin | undefined) ?? "economy",
        adults: Number(process.env.ADULTS ?? "1"),
        maxStops,
        currency: process.env.CURRENCY ?? "EUR",
        maxResults: 6,
        video,
      });
      console.log(
        `${result.origin.name} (${result.origin.code}) → ${result.destination.name} (${result.destination.code}) : ` +
          `${result.count}/${result.totalAvailable} vols en ${Date.now() - t0} ms`,
      );
      console.log("URL:", result.url);
      if (result.priceInsights) {
        console.log("Price insights:", {
          lowestPrice: result.priceInsights.lowestPrice,
          priceLevel: result.priceInsights.priceLevel,
          typicalPriceRange: result.priceInsights.typicalPriceRange,
          historyPoints: result.priceInsights.history.length,
        });
      }
      if (result.video) {
        const out = process.env.VIDEO_OUT ?? "google-flights-smoke.webm";
        writeFileSync(out, result.video);
        console.log(`Vidéo : ${out} (${result.video.length} octets)`);
      }
      for (const flight of result.flights) {
        const legStr = flight.legs.map((l) => `${l.flightNumber}(${l.departureAirportCode}->${l.arrivalAirportCode})`).join("+");
        console.log(
          `[${flight.category.padEnd(5)}] ${String(flight.price ?? "-").padStart(5)} ${result.currency}  ` +
            `${flight.departure} → ${flight.arrival}  ${flight.durationMinutes}m  ${flight.stops} esc.  ${legStr}`,
        );
      }

      // Si aller-retour, teste aussi get_return_flights sur le premier vol ; si aller simple et BOOKING=1, teste get_booking_options.
      const first = result.flights[0];
      if (first?.returnSearchToken && process.env.TEST_RETURN === "1") {
        const tRet = Date.now();
        const returns = await getReturnFlights(session, { returnSearchToken: first.returnSearchToken, maxResults: 3 });
        console.log(`\nReturn flights (${returns.count}/${returns.totalAvailable} en ${Date.now() - tRet} ms):`);
        for (const ret of returns.flights) {
          console.log(
            `  ${ret.price} ${returns.currency}  ${ret.departure} → ${ret.arrival}  ${ret.airlines}  bookingToken=${Boolean(ret.bookingToken)}`,
          );
        }
        if (returns.flights[0]?.bookingToken && process.env.TEST_BOOKING === "1") {
          const tBook = Date.now();
          const booking = await getBookingOptions(session, { bookingToken: returns.flights[0].bookingToken });
          console.log(`\nBooking options (${booking.count} en ${Date.now() - tBook} ms):`);
          for (const opt of booking.options.slice(0, 5)) {
            console.log(`  ${opt.price} ${opt.currency}  ${opt.provider} (${opt.fareName ?? "standard"}) airline=${opt.isAirline}`);
          }
        }
      } else if (first?.bookingToken && process.env.TEST_BOOKING === "1") {
        const tBook = Date.now();
        const booking = await getBookingOptions(session, { bookingToken: first.bookingToken });
        console.log(`\nBooking options (${booking.count} en ${Date.now() - tBook} ms):`);
        for (const opt of booking.options.slice(0, 6)) {
          console.log(
            `  ${opt.price} ${opt.currency}  ${opt.provider} (${opt.fareName ?? "standard"}) airline=${opt.isAirline} carryOn=${opt.carryOnBag} checked=${opt.checkedBag}(${opt.checkedBagFee})`,
          );
        }
      }

      process.exitCode = result.flights.length ? 0 : 1;
    }
  }
} finally {
  await session.close();
}
