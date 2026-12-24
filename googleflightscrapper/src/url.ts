/**
 * Construction des URLs Google Flights (paramètres protobuf `tfs` et `tfu`).
 *
 * Prend en charge :
 *  - les codes IATA d'aéroport (`CDG`, type 1) et les identifiants Freebase de
 *    ville/région (`/m/05qtj`, type 2, couvrant tous les aéroports d'une ville) ;
 *  - tous les filtres (escales, compagnies, aéroports de correspondance, plages
 *    horaires, durée totale, durée d'escale, émissions, prix max, bagages,
 *    billets séparés, Basic Economy) ;
 *  - la présélection de segments (champ 4 d'un trajet) pour récupérer les vols
 *    retour assortis ou les options de réservation (`/travel/flights/booking`).
 */

export type Cabin = "economy" | "premium_economy" | "business" | "first";

const CABINS: Record<Cabin, number> = {
  economy: 1,
  premium_economy: 2,
  business: 3,
  first: 4,
};

const PASSENGERS = {
  adult: 1,
  child: 2,
  infantInSeat: 3,
  infantOnLap: 4,
} as const;

export type SelectedSegment = {
  origin: string;
  date: string;
  destination: string;
  carrier: string;
  flightNumber: string;
};

export type FlightFilters = {
  adults?: number;
  children?: number;
  infantsInSeat?: number;
  infantsOnLap?: number;
  cabin?: Cabin;
  maxStops?: number | null;
  airlines?: string[] | null;
  excludeAirlines?: string[] | null;
  connectingAirports?: string[] | null;
  excludeConnectingAirports?: string[] | null;
  earliestDepartureHour?: number | null;
  latestDepartureHour?: number | null;
  earliestArrivalHour?: number | null;
  latestArrivalHour?: number | null;
  maxDurationMinutes?: number | null;
  minLayoverMinutes?: number | null;
  maxLayoverMinutes?: number | null;
  lessEmissionsOnly?: boolean;
  maxPrice?: number | null;
  carryOnBags?: number;
  checkedBags?: number;
  hideSeparateAndSelfTransfer?: boolean;
  excludeBasicEconomy?: boolean;
  currency?: string;
};

export type SearchUrlParams = FlightFilters & {
  /** Code IATA (`CDG`) ou identifiant Freebase de ville (`/m/05qtj`). */
  origin: string;
  /** Code IATA (`JFK`) ou identifiant Freebase de ville (`/m/02_286`). */
  destination: string;
  departDate: string;
  returnDate?: string | null;
  selectedOutbound?: SelectedSegment[];
  selectedReturn?: SelectedSegment[];
};

const encoder = new TextEncoder();

function varint(value: number): Uint8Array {
  const out: number[] = [];
  let n = BigInt(value);
  while (n > 0x7fn) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return new Uint8Array(out);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const pInt = (field: number, value: number) => concat(varint(field << 3), varint(value));
const pBool = (field: number, value: boolean) => pInt(field, value ? 1 : 0);
const pBytes = (field: number, value: string | Uint8Array) => {
  const payload = typeof value === "string" ? encoder.encode(value) : value;
  return concat(varint((field << 3) | 2), varint(payload.length), payload);
};

function normalizeCodes(values?: string[] | null): string[] {
  return (values ?? []).map((value) => value.trim().toUpperCase()).filter(Boolean);
}

function encodePlace(code: string): Uint8Array {
  const trimmed = code.trim();
  // Identifiant Freebase (`/m/...` ou `/g/...`) : type 2 (ville/région) ; sinon type 1 (aéroport IATA).
  if (trimmed.startsWith("/")) {
    return concat(pInt(1, 2), pBytes(2, trimmed));
  }
  return concat(pInt(1, 1), pBytes(2, trimmed.toUpperCase()));
}

function encodeSelectedSegment(seg: SelectedSegment): Uint8Array {
  return concat(
    pBytes(1, seg.origin.toUpperCase()),
    pBytes(2, seg.date),
    pBytes(3, seg.destination.toUpperCase()),
    pBytes(5, seg.carrier.toUpperCase()),
    pBytes(6, seg.flightNumber),
  );
}

function encodeLeg(
  date: string,
  origin: string,
  destination: string,
  filters: FlightFilters,
  selected?: SelectedSegment[],
): Uint8Array {
  const parts: Uint8Array[] = [pBytes(2, date)];

  for (const seg of selected ?? []) {
    parts.push(pBytes(4, encodeSelectedSegment(seg)));
  }
  if (filters.maxStops != null) {
    parts.push(pInt(5, filters.maxStops));
  }
  for (const code of normalizeCodes(filters.airlines)) {
    parts.push(pBytes(6, code));
  }
  for (const code of normalizeCodes(filters.excludeAirlines)) {
    parts.push(pBytes(7, code));
  }
  for (const [field, value] of [
    [8, filters.earliestDepartureHour],
    [9, filters.latestDepartureHour],
    [10, filters.earliestArrivalHour],
    [11, filters.latestArrivalHour],
    [12, filters.maxDurationMinutes],
  ] as const) {
    if (value != null) parts.push(pInt(field, value));
  }

  parts.push(pBytes(13, encodePlace(origin)));
  parts.push(pBytes(14, encodePlace(destination)));

  for (const code of normalizeCodes(filters.connectingAirports)) {
    parts.push(pBytes(15, code));
  }
  for (const code of normalizeCodes(filters.excludeConnectingAirports)) {
    parts.push(pBytes(16, code));
  }
  if (filters.minLayoverMinutes != null) {
    parts.push(pInt(17, filters.minLayoverMinutes));
  }
  if (filters.maxLayoverMinutes != null) {
    parts.push(pInt(18, filters.maxLayoverMinutes));
  }
  if (filters.lessEmissionsOnly) {
    parts.push(pBytes(19, varint(1)));
  }

  return concat(...parts);
}

const UNLIMITED_PRICE = new Uint8Array([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);

/** Construit la valeur encodée base64url du paramètre `tfs`. */
export function buildTfs(params: SearchUrlParams): string {
  const parts: Uint8Array[] = [
    pInt(1, 28),
    pInt(2, 2),
    pBytes(3, encodeLeg(params.departDate, params.origin, params.destination, params, params.selectedOutbound)),
  ];

  if (params.returnDate) {
    parts.push(
      pBytes(3, encodeLeg(params.returnDate, params.destination, params.origin, params, params.selectedReturn)),
    );
  }

  const passengers: Array<[keyof typeof PASSENGERS, number]> = [
    ["adult", params.adults ?? 1],
    ["child", params.children ?? 0],
    ["infantInSeat", params.infantsInSeat ?? 0],
    ["infantOnLap", params.infantsOnLap ?? 0],
  ];
  for (const [kind, count] of passengers) {
    for (let i = 0; i < count; i++) parts.push(pInt(8, PASSENGERS[kind]));
  }

  parts.push(pInt(9, CABINS[params.cabin ?? "economy"]));

  if (params.maxPrice != null) {
    parts.push(pInt(12, params.maxPrice));
  }
  const carryOn = params.carryOnBags ?? 0;
  const checked = params.checkedBags ?? 0;
  if (carryOn > 0 || checked > 0) {
    parts.push(pBytes(13, concat(pInt(2, carryOn), pInt(3, checked))));
  }
  parts.push(pInt(14, 1));
  parts.push(pBytes(16, UNLIMITED_PRICE));
  if (params.hideSeparateAndSelfTransfer) {
    parts.push(pBool(17, true));
  }
  parts.push(pInt(19, params.returnDate ? 1 : 2));
  if (params.excludeBasicEconomy) {
    parts.push(pBool(25, true));
  }

  return Buffer.from(concat(...parts)).toString("base64url");
}

/** Construit le paramètre `tfu` pour `/travel/flights/booking` à partir du jeton de sélection Google. */
export function buildBookingTfu(selectionToken: string): string {
  return Buffer.from(concat(pBytes(1, selectionToken), pBytes(2, pInt(1, 0)))).toString("base64url");
}

/** Chemin relatif `/travel/flights/search?...` (pour `fetch()` depuis la page chaude). */
export function searchPath(params: SearchUrlParams): string {
  const query = new URLSearchParams({
    tfs: buildTfs(params),
    hl: "en",
    curr: params.currency ?? "EUR",
  });
  return `/travel/flights/search?${query}`;
}

/** URL complète Google Flights pour une recherche. */
export function searchUrl(params: SearchUrlParams): string {
  return `https://www.google.com${searchPath(params)}`;
}

/** URL complète de la page de réservation Google Flights (`/travel/flights/booking?...`). */
export function bookingUrl(params: SearchUrlParams, selectionToken?: string | null): string {
  const query = new URLSearchParams({
    tfs: buildTfs(params),
    ...(selectionToken ? { tfu: buildBookingTfu(selectionToken) } : {}),
    hl: "en",
    curr: params.currency ?? "EUR",
  });
  return `https://www.google.com/travel/flights/booking?${query}`;
}

export type ReturnTokenPayload = {
  v: 1;
  params: SearchUrlParams;
};

export type BookingTokenPayload = {
  v: 1;
  url: string;
  currency: string;
};

export function encodeReturnToken(params: SearchUrlParams): string {
  return Buffer.from(JSON.stringify({ v: 1, params } satisfies ReturnTokenPayload), "utf8").toString("base64url");
}

export function decodeReturnToken(token: string): SearchUrlParams {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Partial<ReturnTokenPayload>;
    if (parsed.v !== 1 || !parsed.params?.origin || !parsed.params?.destination || !parsed.params?.returnDate) {
      throw new Error("jeton incomplet");
    }
    return parsed.params;
  } catch {
    throw new Error("returnSearchToken invalide : utilisez le jeton renvoyé par search_flights en aller-retour.");
  }
}

export function encodeBookingToken(url: string, currency: string): string {
  return Buffer.from(JSON.stringify({ v: 1, url, currency } satisfies BookingTokenPayload), "utf8").toString(
    "base64url",
  );
}

export function decodeBookingToken(token: string): { url: string; currency: string } {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Partial<BookingTokenPayload>;
    if (parsed.v !== 1 || !parsed.url?.startsWith("https://www.google.com/travel/flights/booking")) {
      throw new Error("jeton incomplet");
    }
    return { url: parsed.url, currency: parsed.currency || "EUR" };
  } catch {
    throw new Error("bookingToken invalide : utilisez le jeton renvoyé par search_flights ou get_return_flights.");
  }
}
