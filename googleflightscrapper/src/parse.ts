/**
 * Analyseurs des structures JSON internes de Google Flights :
 *  - `AF_initDataCallback` `ds:1` (HTML SSR) et `GetShoppingResults` (XHR)
 *  - `GetBookingResults` (options de réservation compagnies & agences)
 *  - `GetCalendarPicker` (tarifs journaliers du sélecteur de dates)
 *  - `batchexecute` `H028ib` (auto-complétion d'aéroports et de villes)
 */

import { formatGoogleDateTime } from "./dates";
import type { SelectedSegment } from "./url";

export type FlightLeg = {
  departureAirportCode: string;
  departureAirportName: string;
  departure: string;
  arrivalAirportCode: string;
  arrivalAirportName: string;
  arrival: string;
  durationMinutes: number;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  aircraft: string | null;
  legroom: string | null;
  overnight: boolean;
  emissionsGrams: number | null;
  codeshares: string[];
};

export type FlightLayover = {
  airportCode: string;
  airportName: string;
  city: string | null;
  durationMinutes: number;
  overnight: boolean;
  airportChange: boolean;
};

export type FlightEmissions = {
  grams: number | null;
  typicalGrams: number | null;
  diffPercent: number | null;
  lessEmissions: boolean;
};

export type ParsedFlight = {
  category: "best" | "other";
  price: number | null;
  airlines: string;
  airlineCodes: string[];
  airlineNames: string[];
  stops: number;
  departureAirport: string;
  departureAirportCode: string;
  departureAirportName: string;
  departure: string;
  arrivalAirport: string;
  arrivalAirportCode: string;
  arrivalAirportName: string;
  arrival: string;
  durationMinutes: number;
  overnight: boolean;
  selfTransfer: boolean;
  separateTickets: boolean;
  emissions: FlightEmissions;
  legs: FlightLeg[];
  layovers: FlightLayover[];
  description: string;
  /** Jeton interne Google (ne pas exposer tel quel sans l'encapsuler). */
  rawSelectionToken: string | null;
  /** Segments normalisés pour présélectionner ce vol dans `tfs`. */
  selectedSegments: SelectedSegment[];
};

export type PriceHistoryPoint = {
  date: string;
  price: number;
};

export type PriceInsights = {
  lowestPrice: number | null;
  priceLevel: "low" | "typical" | "high" | null;
  typicalPriceRange: [number, number] | null;
  history: PriceHistoryPoint[];
};

export type AvailableAirline = {
  code: string;
  name: string;
};

export type ParsedShoppingResult = {
  flights: ParsedFlight[];
  priceInsights: PriceInsights | null;
  availableAirlines: AvailableAirline[];
};

export type FareRuleStatus = "included" | "fee" | "not_allowed" | null;

export type BookingOption = {
  provider: string;
  providerCode: string;
  isAirline: boolean;
  fareName: string | null;
  isBasicEconomy: boolean;
  separateTickets: boolean;
  price: number | null;
  currency: string;
  localPrice: number | null;
  localCurrency: string | null;
  carryOnBag: FareRuleStatus;
  checkedBag: FareRuleStatus;
  checkedBagFee: number | null;
  refundable: FareRuleStatus;
  changeable: FareRuleStatus;
  seatSelection: FareRuleStatus;
  priorityBoarding: FareRuleStatus;
  domain: string | null;
  bookingUrl: string;
};

export type AirportChild = {
  code: string;
  name: string;
  city: string;
  distance: string | null;
};

export type AirportLocation = {
  id: string;
  type: "airport" | "city" | "region" | "other";
  name: string;
  shortName: string;
  subtitle: string | null;
  iataCode: string | null;
  airports: AirportChild[];
};

/** Extrait la donnée JSON du bloc `AF_initDataCallback({key: 'ds:1', ...})` dans le HTML SSR. */
export function extractDs1(html: string): any | null {
  const marker = /AF_initDataCallback\(\{key:\s*'ds:1'[\s\S]*?data:/.exec(html);
  if (!marker) return null;
  const start = marker.index + marker[0].length;
  // Trouve la fin exacte du tableau JSON `data:` par comptage de crochets (robuste aux variantes `sideChannel`).
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Décode les payloads JSON d'une réponse Google `)]}'` (`wrb.fr`). */
export function parseWrbFr(body: string): { payloads: any[]; hasError: boolean } {
  const payloads: any[] = [];
  let hasError = false;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[["wrb.fr"')) continue;
    let outer: any;
    try {
      outer = JSON.parse(trimmed);
    } catch {
      continue;
    }
    for (const item of Array.isArray(outer) ? outer : []) {
      if (!Array.isArray(item) || item[0] !== "wrb.fr") continue;
      if (typeof item[2] === "string") {
        try {
          payloads.push(JSON.parse(item[2]));
        } catch {
          // Ignore un bloc illisible
        }
      } else if (item[2] === null && item[5]) {
        hasError = true;
      }
    }
  }
  return { payloads, hasError };
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function formatDurationHuman(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} hr ${m} min`;
  if (h) return `${h} hr`;
  return `${m} min`;
}

function parseLeg(seg: any): FlightLeg | null {
  if (!Array.isArray(seg)) return null;
  const depCode = typeof seg[3] === "string" ? seg[3] : "";
  const arrCode = typeof seg[6] === "string" ? seg[6] : "";
  if (!depCode || !arrCode) return null;

  const flightTuple = Array.isArray(seg[22]) ? seg[22] : [];
  const airlineCode = typeof flightTuple[0] === "string" ? flightTuple[0] : "";
  const numPart = typeof flightTuple[1] === "string" ? flightTuple[1] : "";
  const airlineName = typeof flightTuple[3] === "string" ? flightTuple[3] : airlineCode;
  const flightNumber = airlineCode && numPart ? `${airlineCode} ${numPart}` : numPart || airlineCode;

  const codeshares: string[] = Array.isArray(seg[15])
    ? seg[15]
        .map((cs: any) =>
          Array.isArray(cs) && cs[0] && cs[1] ? `${cs[0]} ${cs[1]}${cs[3] ? ` (${cs[3]})` : ""}` : null,
        )
        .filter((x: string | null): x is string => Boolean(x))
    : [];

  return {
    departureAirportCode: depCode,
    departureAirportName: typeof seg[4] === "string" ? seg[4] : depCode,
    departure: formatGoogleDateTime(seg[20], seg[8]),
    arrivalAirportCode: arrCode,
    arrivalAirportName: typeof seg[5] === "string" ? seg[5] : arrCode,
    arrival: formatGoogleDateTime(seg[21], seg[10]),
    durationMinutes: asInt(seg[11]) ?? 0,
    airlineCode,
    airlineName,
    flightNumber,
    aircraft: typeof seg[17] === "string" ? seg[17] : null,
    legroom: typeof seg[14] === "string" ? seg[14] : null,
    overnight: Boolean(seg[19]),
    emissionsGrams: asInt(seg[31]),
    codeshares,
  };
}

function parseLayovers(raw: unknown): FlightLayover[] {
  if (!Array.isArray(raw)) return [];
  const out: FlightLayover[] = [];
  for (const item of raw) {
    if (!Array.isArray(item)) continue;
    const durationMinutes = asInt(item[0]) ?? 0;
    const arrCode = typeof item[1] === "string" ? item[1] : "";
    const depCode = typeof item[2] === "string" ? item[2] : arrCode;
    const flags = Array.isArray(item[3]) ? item[3] : [];
    out.push({
      airportCode: arrCode || depCode,
      airportName: typeof item[4] === "string" ? item[4] : arrCode,
      city: typeof item[5] === "string" ? item[5] : null,
      durationMinutes,
      overnight: flags.includes(3),
      airportChange: Boolean(arrCode && depCode && arrCode !== depCode),
    });
  }
  return out;
}

function parseFlightEntry(entry: any, category: "best" | "other", currency: string): ParsedFlight | null {
  if (!Array.isArray(entry) || !Array.isArray(entry[0])) return null;
  const info = entry[0];
  const rawSegments = Array.isArray(info[2]) ? info[2] : [];
  const legs = rawSegments.map(parseLeg).filter((leg): leg is FlightLeg => leg !== null);
  if (!legs.length) return null;

  const firstLeg = legs[0];
  const lastLeg = legs[legs.length - 1];
  const depCode = typeof info[3] === "string" ? info[3] : firstLeg.departureAirportCode;
  const arrCode = typeof info[6] === "string" ? info[6] : lastLeg.arrivalAirportCode;
  const depName = firstLeg.departureAirportName;
  const arrName = lastLeg.arrivalAirportName;
  const departure = formatGoogleDateTime(info[4], info[5], firstLeg.departure.slice(0, 10));
  const arrival = formatGoogleDateTime(info[7], info[8], lastLeg.arrival.slice(0, 10));
  const durationMinutes = asInt(info[9]) ?? legs.reduce((sum, leg) => sum + leg.durationMinutes, 0);

  const airlineNames: string[] = Array.isArray(info[1])
    ? info[1].filter((name: unknown): name is string => typeof name === "string" && name.length > 0)
    : [...new Set(legs.map((leg) => leg.airlineName).filter(Boolean))];
  const airlineCodes = [...new Set(legs.map((leg) => leg.airlineCode).filter(Boolean))];
  const airlines = airlineNames.join(", ") || airlineCodes.join(", ");

  const layovers = parseLayovers(info[13]);
  const stops = Math.max(legs.length - 1, 0);

  const emRaw = Array.isArray(info[22]) ? info[22] : null;
  const emGrams = asInt(emRaw?.[7]);
  const emTypical = asInt(emRaw?.[8]);
  const emDiff = asInt(emRaw?.[3]);
  const emissions: FlightEmissions = {
    grams: emGrams,
    typicalGrams: emTypical,
    diffPercent: emDiff,
    lessEmissions: emRaw?.[2] === 1 || (emDiff !== null && emDiff <= -6),
  };

  const price = asInt(entry[1]?.[0]?.[1]);
  const rawSelectionToken = typeof entry[1]?.[1] === "string" ? entry[1][1] : null;

  const flags = Array.isArray(entry[5]) ? entry[5] : [];
  const separateTickets = Boolean(flags[0]);
  const selfTransfer = Boolean(flags[1]);
  const overnight = Boolean(info[12]) || legs.some((leg) => leg.overnight) || layovers.some((l) => l.overnight);

  const selectedSegments: SelectedSegment[] = rawSegments
    .map((seg: any): SelectedSegment | null => {
      if (!Array.isArray(seg) || !Array.isArray(seg[22])) return null;
      const carrier = typeof seg[22][0] === "string" ? seg[22][0] : "";
      const flightNum = typeof seg[22][1] === "string" ? seg[22][1] : "";
      const segOrigin = typeof seg[3] === "string" ? seg[3] : "";
      const segDest = typeof seg[6] === "string" ? seg[6] : "";
      const depDate = formatGoogleDateTime(seg[20], [0, 0]).slice(0, 10);
      if (!carrier || !flightNum || !segOrigin || !segDest || depDate.startsWith("0000")) return null;
      return { origin: segOrigin, date: depDate, destination: segDest, carrier, flightNumber: flightNum };
    })
    .filter((s: SelectedSegment | null): s is SelectedSegment => s !== null);

  const stopsLabel = stops === 0 ? "Nonstop" : stops === 1 ? "1 stop" : `${stops} stops`;
  const layoverSummary = layovers.length
    ? ` via ${layovers.map((l) => `${l.airportCode} (${formatDurationHuman(l.durationMinutes)})`).join(", ")}`
    : "";
  const priceSummary = price !== null ? `${price} ${currency} · ` : "";
  const description = `${priceSummary}${stopsLabel} with ${airlines} (${depCode} ${departure} → ${arrCode} ${arrival}, ${formatDurationHuman(durationMinutes)}${layoverSummary})`;

  return {
    category,
    price,
    airlines,
    airlineCodes,
    airlineNames,
    stops,
    departureAirport: depName,
    departureAirportCode: depCode,
    departureAirportName: depName,
    departure,
    arrivalAirport: arrName,
    arrivalAirportCode: arrCode,
    arrivalAirportName: arrName,
    arrival,
    durationMinutes,
    overnight,
    selfTransfer,
    separateTickets,
    emissions,
    legs,
    layovers,
    description,
    rawSelectionToken,
    selectedSegments,
  };
}

function parsePriceInsights(raw: unknown): PriceInsights | null {
  if (!Array.isArray(raw)) return null;
  const lowestPrice = asInt(raw[1]?.[1]);
  const lowTypical = asInt(raw[4]?.[1]);
  const highTypical = asInt(raw[5]?.[1]);
  const typicalPriceRange: [number, number] | null =
    lowTypical !== null && highTypical !== null ? [lowTypical, highTypical] : null;

  let priceLevel: PriceInsights["priceLevel"] = null;
  if (lowestPrice !== null && typicalPriceRange) {
    if (lowestPrice < typicalPriceRange[0]) priceLevel = "low";
    else if (lowestPrice > typicalPriceRange[1]) priceLevel = "high";
    else priceLevel = "typical";
  }

  const historyRaw = Array.isArray(raw[10]?.[0]) ? raw[10][0] : [];
  const history: PriceHistoryPoint[] = [];
  for (const point of historyRaw) {
    if (!Array.isArray(point)) continue;
    const ts = asNumber(point[0]);
    const price = asInt(point[1]);
    if (ts !== null && price !== null) {
      history.push({ date: new Date(ts).toISOString().slice(0, 10), price });
    }
  }

  if (lowestPrice === null && !typicalPriceRange && !history.length) return null;
  return { lowestPrice, priceLevel, typicalPriceRange, history };
}

function parseAvailableAirlines(data: any): AvailableAirline[] {
  const raw = data?.[7]?.[1]?.[1];
  if (!Array.isArray(raw)) return [];
  const out: AvailableAirline[] = [];
  for (const item of raw) {
    if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
      out.push({ code: item[0], name: item[1] });
    }
  }
  return out;
}

/** Analyse un bloc `ds:1` ou une liste de chunks `GetShoppingResults`. */
export function parseShoppingPayloads(payloads: any[], currency: string): ParsedShoppingResult {
  const seen = new Set<string>();
  const flights: ParsedFlight[] = [];
  let priceInsights: PriceInsights | null = null;
  let availableAirlines: AvailableAirline[] = [];

  for (const data of payloads) {
    if (!Array.isArray(data)) continue;
    for (const [index, category] of [
      [2, "best"],
      [3, "other"],
    ] as const) {
      const list = data[index]?.[0];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const parsed = parseFlightEntry(entry, category, currency);
        if (!parsed) continue;
        const key = `${parsed.legs.map((l) => `${l.flightNumber}@${l.departure}`).join("|")}|${parsed.price}`;
        if (seen.has(key)) continue;
        seen.add(key);
        flights.push(parsed);
      }
    }
    if (!priceInsights) priceInsights = parsePriceInsights(data[5]);
    if (!availableAirlines.length) availableAirlines = parseAvailableAirlines(data);
  }

  return { flights, priceInsights, availableAirlines };
}

function decodeFareStatus(code: unknown): FareRuleStatus {
  if (code === 1) return "included";
  if (code === 2) return "fee";
  if (code === 4) return "not_allowed";
  return null;
}

function buildClickUrl(clickInfo: unknown, fallbackUrl: string): string {
  if (!Array.isArray(clickInfo)) return fallbackUrl;
  const spec = clickInfo[2];
  if (!Array.isArray(spec) || typeof spec[0] !== "string") return fallbackUrl;
  const base = spec[0];
  const params = new URLSearchParams();
  if (Array.isArray(spec[1])) {
    for (const pair of spec[1]) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
        params.append(pair[0], pair[1]);
      }
    }
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Analyse la réponse `GetBookingResults` en liste d'options de réservation structurées. */
export function parseBookingResults(body: string, currency: string, fallbackUrl: string): BookingOption[] | null {
  const { payloads, hasError } = parseWrbFr(body);
  const options: BookingOption[] = [];

  for (const payload of payloads) {
    const list = payload?.[1]?.[0];
    if (!Array.isArray(list)) continue;
    for (const opt of list) {
      if (!Array.isArray(opt)) continue;
      const providerTuple = Array.isArray(opt[1]?.[0]) ? opt[1][0] : [];
      const providerCode = typeof providerTuple[0] === "string" ? providerTuple[0] : "";
      const provider = typeof providerTuple[1] === "string" ? providerTuple[1] : providerCode;
      if (!provider) continue;

      const isAirline = Boolean(providerTuple[3]);
      const price = asNumber(opt[7]?.[0]?.[1]);
      const localTuple = Array.isArray(opt[8]?.[0]) ? opt[8][0] : null;
      const localCurrency = typeof localTuple?.[0] === "string" ? localTuple[0] : null;
      const localPrice = asNumber(localTuple?.[1]);
      const separateTickets = Boolean(opt[10]);

      const fareBlock = Array.isArray(opt[21]) ? opt[21] : null;
      const fareName = typeof fareBlock?.[3] === "string" ? fareBlock[3] : null;
      const isBasicEconomy = Boolean(fareBlock?.[16]);

      const attrs = new Map<number, FareRuleStatus>();
      if (Array.isArray(fareBlock?.[1])) {
        for (const pair of fareBlock[1]) {
          if (Array.isArray(pair) && typeof pair[0] === "number") {
            attrs.set(pair[0], decodeFareStatus(pair[1]));
          }
        }
      }

      // Frais de 1er bagage en soute (`opt[18][0]`): `[3]` = inclus, `[2, [[null, 75]], ...]` = payant.
      const firstCheckedBag = Array.isArray(opt[18]?.[0]) ? opt[18][0] : null;
      const checkedBagFee =
        firstCheckedBag?.[0] === 2 ? asNumber(firstCheckedBag?.[1]?.[0]?.[1]) : firstCheckedBag?.[0] === 3 ? 0 : null;

      const domain = typeof opt[5]?.[0] === "string" ? opt[5][0].replace(/\/\.\.\.$/, "") : null;

      options.push({
        provider,
        providerCode,
        isAirline,
        fareName,
        isBasicEconomy,
        separateTickets,
        price,
        currency,
        localPrice,
        localCurrency,
        carryOnBag: attrs.get(8) ?? null,
        checkedBag: attrs.get(9) ?? (checkedBagFee === 0 ? "included" : checkedBagFee !== null ? "fee" : null),
        checkedBagFee,
        refundable: attrs.get(2) ?? null,
        changeable: attrs.get(1) ?? null,
        seatSelection: attrs.get(4) ?? null,
        priorityBoarding: attrs.get(3) ?? null,
        domain,
        bookingUrl: buildClickUrl(opt[5], fallbackUrl),
      });
    }
  }

  if (!options.length && hasError) return null;
  return options;
}

/** Analyse `GetCalendarPicker` → Map<`${depart}|${back ?? ""}`, prix | null>, ou `null` si refus Google. */
export function parseCalendarPicker(body: string): Map<string, number | null> | null {
  const { payloads, hasError } = parseWrbFr(body);
  const entries = new Map<string, number | null>();
  for (const payload of payloads) {
    const rows = payload?.[1];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!Array.isArray(row) || typeof row[0] !== "string") continue;
      const depart = row[0];
      const back = typeof row[1] === "string" ? row[1] : "";
      const price = asInt(row[2]?.[0]?.[1]);
      entries.set(`${depart}|${back}`, price);
    }
  }
  if (!entries.size && hasError) return null;
  return entries.size ? entries : null;
}

/** Analyse la réponse `batchexecute` `H028ib` (auto-complétion d'aéroports/villes). */
export function parseAirports(body: string): AirportLocation[] {
  const { payloads } = parseWrbFr(body);
  const out: AirportLocation[] = [];
  const seen = new Set<string>();

  for (const payload of payloads) {
    const groups = payload?.[0];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!Array.isArray(group) || !Array.isArray(group[0])) continue;
      const info = group[0];
      const typeNum = info[0];
      const name = typeof info[1] === "string" ? info[1] : "";
      const shortName = typeof info[2] === "string" ? info[2] : name;
      const subtitle = typeof info[3] === "string" ? info[3] : null;
      const mid = typeof info[4] === "string" ? info[4] : "";
      const iataCode = typeof info[5] === "string" && /^[A-Z]{3}$/.test(info[5]) ? info[5] : null;
      const id = iataCode ?? mid;
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);

      const type: AirportLocation["type"] =
        typeNum === 1 ? "airport" : typeNum === 3 ? "city" : typeNum === 4 ? "region" : "other";

      const airports: AirportChild[] = [];
      if (Array.isArray(group[1])) {
        for (const child of group[1]) {
          const cInfo = Array.isArray(child?.[0]) ? child[0] : null;
          if (!cInfo) continue;
          const code = typeof cInfo[5] === "string" ? cInfo[5] : null;
          if (!code || !/^[A-Z]{3}$/.test(code)) continue;
          airports.push({
            code,
            name: typeof cInfo[1] === "string" ? cInfo[1] : code,
            city: typeof cInfo[2] === "string" ? cInfo[2] : shortName,
            distance: typeof child[1] === "string" ? child[1] : null,
          });
        }
      }

      out.push({ id, type, name, shortName, subtitle, iataCode, airports });
    }
  }
  return out;
}
