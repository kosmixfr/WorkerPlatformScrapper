/** Essai sans la plateforme : bun run src/smoke.ts [DÉPART ARRIVÉE AAAA-MM-JJ|AAAA-MM]. */

import { addDays, parisToday } from "./dates";
import { SncfSession } from "./session";
import { monthPrices, resolvePlace, searchJourneys, type Route } from "./sncf";

const [origin = "Paris", destination = "Lyon", when = addDays(parisToday(), 21)] = process.argv.slice(2);
const session = new SncfSession();

try {
  const route: Route = {
    origin: await resolvePlace(session, origin),
    destination: await resolvePlace(session, destination),
    passengers: [{ type: "adult" }],
    directOnly: false,
  };
  console.log(`${route.origin.label} → ${route.destination.label}, ${when}`);
  if (when.length === 7) {
    console.log(JSON.stringify(await monthPrices(session, route, when)));
  } else {
    const { trains, messages, bestPrices } = await searchJourneys(session, route, when, "00:00", 30);
    for (const train of trains) {
      console.log(
        `${train.departure} → ${train.arrival}  ${train.description.padEnd(20)} ${train.trainNumbers.join("+").padEnd(16)}`,
        train.price === null ? (train.status ?? "-") : `${train.price} €`,
      );
    }
    console.log(JSON.stringify({ count: trains.length, messages, bestPrices }));
    console.log(JSON.stringify(trains.find((train) => train.offers.length), null, 1));
    if (!trains.length) process.exitCode = 1;
  }
} finally {
  await session.close();
}
