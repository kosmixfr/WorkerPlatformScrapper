/**
 * Extraction de l'URL d'un challenge DataDome.
 *
 * Une réponse 403 de DataDome ne contient pas directement l'URL du challenge :
 * elle publie `var dd = {...}` et charge `https://ct.captcha-delivery.com/i.js`,
 * qui construit lui-même l'iframe `/interstitial/?initialCid=...`. On reproduit
 * cette construction (paramètres et encodage de `i.js`) pour fournir à CapSolver
 * une URL de challenge exploitable.
 */

const HOST_SUFFIXES = ["captcha-delivery.com", "datado.me"];
const DEFAULT_HOST = "geo.captcha-delivery.com";
const URL_PATTERN = /(?:https?:)?\/\/[^\s"'<>\\]*(?:captcha-delivery\.com|datado\.me)[^\s"'<>\\]*/gi;

function hostAllowed(host: string): boolean {
  const lower = host.toLowerCase();
  return HOST_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

/** Vrai pour une URL de challenge DataDome (`/interstitial/` ou `/captcha/`), pas pour `i.js`. */
export function isChallengeUrl(url: string): boolean {
  try {
    const parsed = new URL(url.startsWith("//") ? `https:${url}` : url);
    if (!hostAllowed(parsed.hostname)) return false;
    if (!/^\/(?:interstitial|captcha)\/?$/i.test(parsed.pathname)) return false;
    return parsed.searchParams.has("initialCid") || (parsed.searchParams.has("cid") && parsed.searchParams.has("hash"));
  } catch {
    return false;
  }
}

/** Vrai si le texte ressemble à une réponse ou une page de blocage DataDome. */
export function isDataDomeChallenge(text: string): boolean {
  return /captcha-delivery|var\s+dd\s*=\s*\{|["']host["']\s*:\s*["'][^"']*captcha-delivery/i.test(text);
}

function normalise(text: string): string {
  return text
    .replace(/\\u002[fF]/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
}

function extractDdObject(text: string): string | undefined {
  const object = text.match(/(?:(?:var|let|const)\s+|window\.)?dd\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i);
  if (object) return object[1];
  // Certaines pages injectent l'objet sans balise </script> adjacente.
  if (/["']cid["']\s*:/.test(text) && /["']hsh["']\s*:/.test(text)) {
    const start = text.search(/\{/);
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) return text.slice(start, end + 1);
  }
  return undefined;
}

/** Lit un champ `'clé':'valeur'` ou `'clé':123` de l'objet `dd`. */
function field(source: string, name: string): string | undefined {
  const quoted = source.match(new RegExp(`["']${name}["']\\s*:\\s*["']([^"']*)["']`));
  if (quoted) return quoted[1];
  const numeric = source.match(new RegExp(`["']${name}["']\\s*:\\s*(-?\\d+)`));
  return numeric?.[1];
}

/** Vrai si l'objet `dd` indique une IP directement bannie (`t: "bv"`). */
export function isBannedChallenge(text: string): boolean {
  const source = extractDdObject(normalise(text));
  return source !== undefined && field(source, "t") === "bv";
}

/**
 * Construit l'URL que `i.js` met dans l'iframe du challenge à partir de l'objet
 * `dd` présent dans la réponse 403. `referer` est l'URL de la page protégée.
 */
export function buildChallengeUrl(text: string, referer: string, fallbackCookie?: string): string | undefined {
  const source = extractDdObject(normalise(text));
  if (!source) return undefined;
  const cid = field(source, "cid");
  const hash = field(source, "hsh");
  if (!cid || !hash) return undefined;
  const rawHost = field(source, "host") ?? field(source, "hostname") ?? DEFAULT_HOST;
  const host = /^[a-z0-9.-]+$/i.test(rawHost) && hostAllowed(rawHost) ? rawHost : DEFAULT_HOST;
  const cookie = field(source, "cookie") || fallbackCookie || "";
  const s = field(source, "s");
  const e = field(source, "e");
  const b = field(source, "b");
  const t = field(source, "t");
  const rt = field(source, "rt");
  const slider = rt === "c" || t === "fe" || (!rt && !!e) || /c\.js/i.test(text);
  const cpMatch = source.match(/["']cp["']\s*:\s*\{([^}]*)\}/);
  let cp = "";
  if (cpMatch) {
    const name = field(cpMatch[1], "name");
    const value = field(cpMatch[1], "value");
    if (name && value) cp = `&${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
  }
  let url = `https://${host}${slider ? "/captcha/" : "/interstitial/"}?initialCid=${encodeURIComponent(cid)}`;
  url += `&hash=${encodeURIComponent(hash)}`;
  url += `&cid=${encodeURIComponent(cookie)}`;
  if (slider) url += `&t=${encodeURIComponent(t || "fe")}`;
  url += `&referer=${encodeURIComponent(referer)}`;
  if (s) url += `&s=${s}`;
  if (slider) {
    if (e) url += `&e=${e}`;
  } else if (b) {
    url += `&b=${b}`;
  }
  url += "&dm=cd";
  return `${url}${cp}`;
}

/**
 * Cherche d'abord une URL de challenge explicite dans le texte, puis la
 * reconstruit depuis l'objet `dd` s'il s'agit d'une page de blocage.
 */
export function extractChallengeUrl(
  text: string,
  referer: string,
  fallbackCookie?: string,
): string | undefined {
  if (!text) return undefined;
  const normalised = normalise(text);
  for (const match of normalised.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[),.;]+$/, "");
    if (isChallengeUrl(url)) return url.startsWith("//") ? `https:${url}` : url;
  }
  return buildChallengeUrl(normalised, referer, fallbackCookie);
}
