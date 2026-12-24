/** Utilitaires de dates ISO (AAAA-MM-JJ) pour Google Flights. */

const PARIS_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Date du jour à Paris (`AAAA-MM-JJ`). */
export function todayIso(): string {
  return PARIS_DATE.format(new Date());
}

/** Vrai si la chaîne `AAAA-MM-JJ` désigne un jour calendrier réel. */
export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/** Ajoute `days` jours à une date `AAAA-MM-JJ`. */
export function addDays(iso: string, days: number): string {
  const value = new Date(`${iso}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Nombre de jours entre `from` et `to` (`to - from`). */
export function diffDays(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/** Toutes les dates `AAAA-MM-JJ` d'un mois `AAAA-MM`. */
export function monthDates(month: string): string[] {
  const [yearStr, monthStr] = month.split("-");
  const year = Number(yearStr);
  const monthNum = Number(monthStr);
  const count = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const out: string[] = [];
  for (let day = 1; day <= count; day++) {
    out.push(`${yearStr}-${monthStr}-${String(day).padStart(2, "0")}`);
  }
  return out;
}

/** Convertit les tuples Google `[Y, M, D]` et `[h, m?]` en `AAAA-MM-JJTHH:MM`. */
export function formatGoogleDateTime(
  dateTuple: unknown,
  timeTuple: unknown,
  fallbackDate?: string,
): string {
  const d = Array.isArray(dateTuple) ? dateTuple : null;
  const t = Array.isArray(timeTuple) ? timeTuple : null;
  const datePart =
    d && d.length >= 3 && typeof d[0] === "number" && typeof d[1] === "number" && typeof d[2] === "number"
      ? `${String(d[0]).padStart(4, "0")}-${String(d[1]).padStart(2, "0")}-${String(d[2]).padStart(2, "0")}`
      : (fallbackDate ?? "0000-00-00");
  // Google omet les minutes quand elles valent 0 (`[21]` au lieu de `[21, 0]`).
  const hour = typeof t?.[0] === "number" ? t[0] : 0;
  const minute = typeof t?.[1] === "number" ? t[1] : 0;
  return `${datePart}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
