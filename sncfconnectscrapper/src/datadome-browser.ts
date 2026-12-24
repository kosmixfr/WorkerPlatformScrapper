/**
 * Résolution d'un challenge DataDome dans le navigateur furtif lui-même.
 *
 * La chaîne de proxys de la plateforme n'est pas joignable depuis les serveurs
 * CapSolver et le cookie DataDome est lié à l'IP, au user-agent et au navigateur
 * qui ont ouvert le challenge. On résout donc sur place, inspiré du solveur
 * open-source imnotarobot (`layers/profile.py`, `imaging.py`, `browser.py`) :
 *  - l'interstitial (device check) se valide seul dans un navigateur propre ;
 *  - un slider simple est tiré jusqu'à sa cible (`.sliderTarget`) ;
 *  - un puzzle est résolu par corrélation croisée normalisée masquée (NCC)
 *    calculée dans les canvas du frame ;
 *  - le cookie `datadome` est capté dans la réponse JSON DataDome ou dans le
 *    pot de cookies du contexte, puis réinjecté par `session.ts` sur
 *    `.sncf-connect.com`.
 *
 * Si aucun frame n'est affiché alors que l'URL du challenge est connue (réponse
 * API 403 sans iframe), une iframe est injectée dans la page.
 */

import type { Frame, Page, Response } from "playwright-core";

import { parseDataDomeCookie } from "./capsolver";

const SLIDER_PART = "captcha-delivery.com/captcha";
const INTERSTITIAL_PART = "captcha-delivery.com/interstitial";
const CAPTCHA_HOST = /(?:^|\.)(?:captcha-delivery\.com|datado\.me)$/i;
const INJECTED_ATTR = "data-sncf-datadome-challenge";

export type DataDomeBrowserResult = {
  status: "passed" | "failed" | "hard_block" | "not_appeared";
  /** Cookie normalisé `datadome=valeur` (ou nom renvoyé par DataDome). */
  cookie?: string;
  /** Réponse brute `datadome=...; Max-Age=...` captée dans un JSON DataDome. */
  setCookie?: string;
  detail?: string;
};

export type DataDomeBrowserOptions = {
  /** URL du challenge extraite de la réponse 403, pour injecter une iframe si besoin. */
  challengeUrl?: string;
  timeoutMs?: number;
  attempts?: number;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min: number, max: number) => min + Math.random() * (max - min);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function debug(...args: unknown[]): void {
  if (process.env.SNCF_DEBUG) console.log("[sncf-debug] datadome-browser", ...args);
}

/** Cherche le frame du slider DataDome (`/captcha/`). */
export function findSliderFrame(page: Page): Frame | undefined {
  return page.frames().find((frame) => frame.url().includes(SLIDER_PART));
}

/** Cherche le frame de l'interstitial DataDome (`/interstitial/`). */
export function findInterstitialFrame(page: Page): Frame | undefined {
  return page.frames().find((frame) => frame.url().includes(INTERSTITIAL_PART));
}

function anyChallengeFrame(page: Page): Frame | undefined {
  return findSliderFrame(page) ?? findInterstitialFrame(page);
}

/** Vrai si la page (ou un de ses frames) affiche un challenge DataDome. */
export function hasDataDomeBrowserFrame(page: Page): boolean {
  return page.frames().some((frame) => {
    const url = frame.url();
    return url.includes(SLIDER_PART) || url.includes(INTERSTITIAL_PART);
  });
}

/** Lit la valeur du cookie `datadome` du site protégé (pas celui de captcha-delivery). */
async function readSiteCookie(page: Page): Promise<string> {
  const context = page.context();
  let host = "";
  try {
    host = new URL(page.url()).hostname.toLowerCase();
  } catch {
    // page sur about:blank ou URL illisible : on se rabat sur document.cookie
  }
  const cookies = await context.cookies().catch(() => []);
  const matches = cookies.filter((cookie) => {
    if (cookie.name !== "datadome") return false;
    if (!host) return true;
    const domain = cookie.domain.replace(/^\./, "").toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  });
  if (matches.length) {
    // Préfère le domaine le plus large (`.sncf-connect.com`) s'il y en a plusieurs.
    const sorted = [...matches].sort((a, b) => a.domain.length - b.domain.length);
    return sorted[0].value;
  }
  // Un cookie HttpOnly n'est pas dans document.cookie, mais un cookie posé par
  // le parent l'est parfois alors que le contexte tarde à le voir.
  const jar = await page
    .evaluate(() => (typeof document !== "undefined" ? document.cookie : ""))
    .catch(() => "");
  for (const part of String(jar).split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "datadome") return rest.join("=");
  }
  return "";
}

async function readCapturedCookie(page: Page, before: string, captured: string[]): Promise<string | undefined> {
  for (let index = captured.length - 1; index >= 0; index--) {
    const raw = captured[index];
    const { name, value } = parseDataDomeCookie(raw);
    if (value && value !== before) return `${name}=${value}`;
  }
  const value = await readSiteCookie(page);
  if (value && value !== before) return `datadome=${value}`;
  return undefined;
}

async function finish(
  page: Page,
  before: string,
  captured: string[],
): Promise<DataDomeBrowserResult> {
  for (let index = captured.length - 1; index >= 0; index--) {
    const raw = captured[index];
    const { name, value } = parseDataDomeCookie(raw);
    if (value && value !== before) {
      return { status: "passed", cookie: `${name}=${value}`, setCookie: raw };
    }
  }
  const value = await readSiteCookie(page);
  if (!value) return { status: "failed", detail: "cookie datadome introuvable" };
  if (value === before) {
    return { status: "failed", detail: "cookie datadome inchangé", cookie: `datadome=${value}` };
  }
  return { status: "passed", cookie: `datadome=${value}` };
}

async function injectChallengeFrame(page: Page, challengeUrl: string): Promise<boolean> {
  return page
    .evaluate(
      ({ src, attr }) => {
        try {
          const previous = document.querySelector(`iframe[${attr}]`);
          if (previous) previous.remove();
          const iframe = document.createElement("iframe");
          iframe.setAttribute(attr, "1");
          iframe.src = src;
          iframe.width = "420";
          iframe.height = "520";
          iframe.style.cssText =
            "position:fixed;right:12px;bottom:12px;width:420px;height:520px;border:0;" +
            "z-index:2147483647;background:#fff;box-shadow:0 0 12px rgba(0,0,0,.35);";
          (document.body ?? document.documentElement).appendChild(iframe);
          return true;
        } catch {
          return false;
        }
      },
      { src: challengeUrl, attr: INJECTED_ATTR },
    )
    .catch(() => false);
}

async function removeInjectedFrame(page: Page): Promise<void> {
  await page
    .evaluate((attr) => {
      for (const node of Array.from(document.querySelectorAll(`iframe[${attr}]`))) node.remove();
    }, INJECTED_ATTR)
    .catch(() => {});
}

type PuzzleMode = boolean | null;

/** `true` = puzzle avec image, `false` = slider simple, `null` = images en cours de chargement. */
async function puzzleMode(frame: Frame): Promise<PuzzleMode> {
  const className = await frame.evaluate(
    () => (document.querySelector("#captcha__frame") as HTMLElement | null)?.className ?? "",
  );
  const heights = await frame.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLCanvasElement>("#captcha__puzzle canvas")).map((canvas) => canvas.height),
  );
  if (String(className).split(/\s+/).includes("simple") || !heights.length) return false;
  return heights.every((height) => height > 0) ? true : null;
}

type PuzzleShift =
  | { shift: number; score: number; gapX: number; pieceX: number; canvasW: number; cssW: number }
  | { error: string };

/**
 * Calcule le décalage horizontal de la pièce du puzzle vers son emplacement,
 * en pixels CSS de la page, par NCC masquée dans les canvas du frame.
 */
async function puzzleShift(frame: Frame): Promise<PuzzleShift> {
  return frame.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>("#captcha__puzzle canvas"));
    const piece = canvases.find((canvas) => canvas.classList.contains("block")) ?? canvases[1];
    const background = canvases.find((canvas) => canvas !== piece) ?? canvases[0];
    if (!piece || !background) return { error: "canvas du puzzle introuvables" };
    const pw = piece.width;
    const ph = piece.height;
    const bw = background.width;
    const bh = background.height;
    if (!pw || !ph || !bw || !bh) return { error: "canvas du puzzle vides" };
    let pdata: Uint8ClampedArray;
    let bdata: Uint8ClampedArray;
    try {
      const pctx = piece.getContext("2d", { willReadFrequently: true });
      const bctx = background.getContext("2d", { willReadFrequently: true });
      if (!pctx || !bctx) return { error: "contexte 2d indisponible" };
      pdata = pctx.getImageData(0, 0, pw, ph).data;
      bdata = bctx.getImageData(0, 0, bw, bh).data;
    } catch (error) {
      return { error: `lecture des canvas impossible : ${error instanceof Error ? error.message : String(error)}` };
    }

    // Boîte englobante de la pièce (alpha > 128), comme Image.getbbox() côté Python.
    let minX = pw;
    let minY = ph;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        if (pdata[(y * pw + x) * 4 + 3] > 128) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return { error: "aucune pièce de puzzle détectée" };
    const cropW = maxX - minX + 1;
    const cropH = maxY - minY + 1;
    if (cropW > bw || minY + cropH > bh) return { error: "pièce plus grande que le fond" };

    // Fond en niveaux de gris (0.299 R + 0.587 V + 0.114 B).
    const bgGray = new Float64Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      const offset = i * 4;
      bgGray[i] = 0.299 * bdata[offset] + 0.587 * bdata[offset + 1] + 0.114 * bdata[offset + 2];
    }

    const size = cropW * cropH;
    const cropGray = new Float64Array(size);
    const mask = new Uint8Array(size);
    let n = 0;
    let maskedSum = 0;
    for (let row = 0; row < cropH; row++) {
      const py = minY + row;
      for (let col = 0; col < cropW; col++) {
        const px = minX + col;
        const offset = (py * pw + px) * 4;
        const index = row * cropW + col;
        const gray = 0.299 * pdata[offset] + 0.587 * pdata[offset + 1] + 0.114 * pdata[offset + 2];
        cropGray[index] = gray;
        if (pdata[offset + 3] > 128) {
          mask[index] = 1;
          n++;
          maskedSum += gray;
        }
      }
    }
    if (n < 16) {
      // Masque trop petit : on corrèle l'image entière, comme le solveur Python.
      n = size;
      maskedSum = 0;
      for (let i = 0; i < size; i++) {
        mask[i] = 1;
        maskedSum += cropGray[i];
      }
    }
    const mean = maskedSum / n;
    const pz = new Float64Array(size);
    let pnorm2 = 0;
    for (let i = 0; i < size; i++) {
      const value = mask[i] ? cropGray[i] - mean : 0;
      pz[i] = value;
      pnorm2 += value * value;
    }
    const pnorm = Math.sqrt(pnorm2) || 1e-9;

    let bestX = 0;
    let bestScore = -Infinity;
    const maxStart = bw - cropW;
    for (let startX = 0; startX <= maxStart; startX++) {
      let s1 = 0;
      let s2 = 0;
      let num = 0;
      for (let row = 0; row < cropH; row++) {
        const bgRow = (minY + row) * bw + startX;
        const pRow = row * cropW;
        for (let col = 0; col < cropW; col++) {
          const index = pRow + col;
          if (!mask[index]) continue;
          const value = bgGray[bgRow + col];
          s1 += value;
          s2 += value * value;
          num += value * pz[index];
        }
      }
      const variance = Math.max(s2 - (s1 * s1) / n, 1e-9);
      const score = num / (Math.sqrt(variance) * pnorm);
      if (score > bestScore) {
        bestScore = score;
        bestX = startX;
      }
    }

    const cssWidth = background.getBoundingClientRect().width || bw;
    const shift = ((bestX - minX) * cssWidth) / bw;
    return { shift, score: bestScore, gapX: bestX, pieceX: minX, canvasW: bw, cssW: cssWidth };
  });
}

type ReadyResult =
  | { kind: "ready" }
  | { kind: "hard_block"; detail: string }
  | { kind: "gone" }
  | { kind: "timeout"; detail: string };

async function waitReady(frame: Frame, page: Page, deadline: number): Promise<ReadyResult> {
  for (let step = 0; step < 30; step++) {
    if (Date.now() > deadline) return { kind: "timeout", detail: "délai de résolution DataDome dépassé" };
    let sliderCount = 0;
    try {
      sliderCount = await frame.locator(".sliderContainer .slider").count();
    } catch {
      return findSliderFrame(page) === frame ? { kind: "timeout", detail: "frame DataDome instable" } : { kind: "gone" };
    }
    if (sliderCount > 0) {
      const canvasCount = await frame.locator("#captcha__puzzle canvas").count().catch(() => 0);
      if (canvasCount > 0) {
        const mode = await puzzleMode(frame).catch(() => null);
        if (mode === null) {
          await sleep(300);
          continue;
        }
      }
      return { kind: "ready" };
    }
    // Le slider n'a pas chargé ou a expiré : DataDome propose de réessayer.
    const retry = frame.locator("button.retryLink:visible");
    if ((await retry.count().catch(() => 0)) > 0) {
      await retry.first().click({ timeout: 2_000 }).catch(() => {});
      await sleep(1_500);
      continue;
    }
    const text = await frame
      .evaluate(() => (document.body ? document.body.innerText : ""))
      .catch(() => "");
    const showHuman = await frame.locator("#show-human-auth").count().catch(() => 0);
    const captchaFrame = await frame.locator("#captcha__frame").count().catch(() => 0);
    if (showHuman > 0 && captchaFrame === 0) {
      const ip = String(text).match(/\bIP\s+([0-9a-fA-F:.]{7,})/);
      return {
        kind: "hard_block",
        detail: ip ? `IP ${ip[1]} bloquée sans challenge` : "IP bloquée sans challenge",
      };
    }
    await sleep(500);
  }
  return { kind: "timeout", detail: "slider DataDome non apparu" };
}

async function dragLikeHand(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
  steps = 28,
): Promise<void> {
  const { x: x0, y: y0 } = start;
  const { x: x1, y: y1 } = end;
  const cx = (x0 + x1) / 2 + rand(-30, 30);
  const cy = (y0 + y1) / 2 + rand(-30, 30);
  await page.mouse.move(x0, y0);
  await sleep(rand(100, 250));
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    let t = i / steps;
    t = t * t * (3 - 2 * t);
    const x = (1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * x1;
    const y = (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * y1;
    await page.mouse.move(x, y);
    await sleep(rand(8, 25));
  }
  await page.mouse.move(x1, y1);
  await sleep(rand(100, 200));
  await page.mouse.up();
}

async function slide(page: Page, frame: Frame): Promise<string> {
  const handle = await frame.locator(".sliderContainer .slider").first().boundingBox();
  if (!handle) throw new Error("poignée du slider introuvable");
  const start = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  let end = { ...start };
  if (await puzzleMode(frame)) {
    const info = await puzzleShift(frame);
    if ("error" in info) throw new Error(info.error);
    end = { x: start.x + info.shift, y: start.y };
    debug("puzzle", info);
  } else {
    const target = await frame.locator(".sliderContainer .sliderTarget").first().boundingBox().catch(() => null);
    if (target) {
      end = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
    } else {
      const track = await frame.locator(".sliderContainer").first().boundingBox().catch(() => null);
      if (!track) throw new Error("piste du slider introuvable");
      end = { x: track.x + track.width - handle.width / 2, y: start.y };
    }
  }
  debug("drag", start, "->", end);
  await dragLikeHand(page, start, end);
  return `drag ${Math.round(start.x)},${Math.round(start.y)} -> ${Math.round(end.x)},${Math.round(end.y)}`;
}

async function waitCleared(page: Page, before: string, captured: string[], deadline: number): Promise<boolean> {
  for (let step = 0; step < 30; step++) {
    if (Date.now() > deadline) return false;
    await sleep(500);
    const fresh = await readCapturedCookie(page, before, captured);
    const slider = findSliderFrame(page);
    if (!slider) {
      if (fresh) return true;
      // Le frame a disparu mais le cookie peut arriver par postMessage : on laisse le temps.
      if (!findInterstitialFrame(page) && step > 4 && !(await anyChallengeFrame(page))) return false;
      continue;
    }
    const failed = await slider
      .locator(".sliderContainer.sliderContainer_fail, .toast.error")
      .count()
      .catch(() => 0);
    if (failed > 0) {
      await sleep(1_500);
      return false;
    }
  }
  return !!(await readCapturedCookie(page, before, captured));
}

/**
 * Résout le challenge DataDome affiché (ou à injecter) dans la page du
 * navigateur. Ne lève pas : renvoie un statut `passed`, `failed`, `hard_block`
 * (IP bloquée sans challenge) ou `not_appeared`.
 */
export async function solveDataDomeInBrowser(
  page: Page,
  options: DataDomeBrowserOptions = {},
): Promise<DataDomeBrowserResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 75_000);
  const attempts = Math.max(1, options.attempts ?? 3);
  const challengeUrl = options.challengeUrl;
  const captured: string[] = [];
  let injected = false;

  const onResponse = (response: Response): void => {
    void (async () => {
      try {
        const url = response.url();
        const host = new URL(url).hostname;
        if (!CAPTCHA_HOST.test(host)) return;
        if (response.request().method() !== "POST") return;
        const contentType = (response.headers()["content-type"] ?? "").toLowerCase();
        // La réponse de validation DataDome est un JSON `{ "cookie": "datadome=..." }`.
        if (contentType && !contentType.includes("json") && !/\/captcha\/|\/interstitial\//i.test(url)) return;
        const data = (await response.json().catch(() => undefined)) as
          | { cookie?: unknown; setCookie?: unknown }
          | undefined;
        const raw =
          typeof data?.cookie === "string"
            ? data.cookie
            : typeof data?.setCookie === "string"
              ? data.setCookie
              : undefined;
        if (raw && /datadome=/.test(raw)) {
          captured.push(raw);
          debug("cookie capté dans la réponse", url.slice(0, 100));
        }
      } catch {
        // Réponse non JSON ou déjà consommée : sans conséquence.
      }
    })();
  };
  page.on("response", onResponse);

  try {
    const before = await readSiteCookie(page);
    debug("cookie initial", before.length, "challengeUrl", challengeUrl?.slice(0, 100));

    // 1. Laisser i.js créer l'iframe ; sinon injecter l'URL du challenge.
    const appearDeadline = Math.min(deadline, Date.now() + 6_000);
    while (Date.now() < appearDeadline && !anyChallengeFrame(page)) {
      if (await readCapturedCookie(page, before, captured)) break;
      await sleep(250);
    }
    let early = await finish(page, before, captured);
    if (early.status === "passed") return early;

    if (!anyChallengeFrame(page) && challengeUrl) {
      injected = await injectChallengeFrame(page, challengeUrl);
      debug("iframe challenge injectée", injected);
      if (injected) {
        const injectDeadline = Math.min(deadline, Date.now() + 8_000);
        while (Date.now() < injectDeadline && !anyChallengeFrame(page)) {
          if (await readCapturedCookie(page, before, captured)) break;
          await sleep(250);
        }
      }
    }
    early = await finish(page, before, captured);
    if (early.status === "passed") return early;
    if (!anyChallengeFrame(page)) {
      return {
        status: "not_appeared",
        detail: "aucun challenge DataDome affiché dans le navigateur",
      };
    }

    let lastDetail = "challenge DataDome non résolu";

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (Date.now() > deadline) {
        lastDetail = "délai de résolution DataDome dépassé";
        break;
      }
      let slider = findSliderFrame(page);
      if (!slider) {
        // Interstitial (device check) : se valide seul, ou bascule vers le slider.
        const waitUntil = Math.min(deadline, Date.now() + 20_000);
        while (Date.now() < waitUntil) {
          slider = findSliderFrame(page);
          if (slider) break;
          if (!findInterstitialFrame(page)) {
            const fresh = await finish(page, before, captured);
            if (fresh.status === "passed") return fresh;
            // Laisse une chance au cookie posé par postMessage de se propager.
            await sleep(500);
            const retryFresh = await finish(page, before, captured);
            if (retryFresh.status === "passed") return retryFresh;
            break;
          }
          await sleep(300);
        }
        slider = findSliderFrame(page);
      }

      if (!slider) {
        const fresh = await finish(page, before, captured);
        if (fresh.status === "passed") return fresh;
        lastDetail = fresh.detail ?? "challenge DataDome disparu sans cookie valide";
        // Le challenge a disparu sans passer : inutile de tirer un slider absent.
        if (!anyChallengeFrame(page)) {
          if (!injected && challengeUrl) {
            injected = await injectChallengeFrame(page, challengeUrl);
            if (injected) {
              const injectDeadline = Math.min(deadline, Date.now() + 5_000);
              while (Date.now() < injectDeadline && !anyChallengeFrame(page)) await sleep(250);
              if (anyChallengeFrame(page)) continue;
            }
          }
          break;
        }
        continue;
      }

      // 2. Attendre que le slider soit prêt (ou détecter un blocage IP).
      const ready = await waitReady(slider, page, deadline);
      if (ready.kind === "hard_block") return { status: "hard_block", detail: ready.detail };
      if (ready.kind === "gone") {
        const fresh = await finish(page, before, captured);
        if (fresh.status === "passed") return fresh;
        lastDetail = fresh.detail ?? "challenge DataDome disparu";
        continue;
      }
      if (ready.kind === "timeout") {
        const fresh = await finish(page, before, captured);
        if (fresh.status === "passed") return fresh;
        lastDetail = ready.detail;
        continue;
      }

      // 3. Tirer le slider (cible ou décalage NCC du puzzle).
      try {
        const info = await slide(page, slider);
        debug("tentative", attempt + 1, info);
      } catch (error) {
        lastDetail = `slider DataDome : ${errorMessage(error)}`;
        debug("échec du glissement", errorMessage(error));
        continue;
      }

      // 4. Attendre la validation et le nouveau cookie.
      const cleared = await waitCleared(page, before, captured, deadline);
      const fresh = await finish(page, before, captured);
      if (fresh.status === "passed") return fresh;
      lastDetail = cleared ? "cookie datadome non renouvelé" : "slider DataDome refusé";
    }

    const final = await finish(page, before, captured);
    if (final.status === "passed") return final;
    return {
      status: "failed",
      detail: lastDetail || final.detail || "échec du solveur DataDome",
      cookie: final.cookie,
      setCookie: final.setCookie,
    };
  } finally {
    page.off("response", onResponse);
    if (injected) await removeInjectedFrame(page);
  }
}
