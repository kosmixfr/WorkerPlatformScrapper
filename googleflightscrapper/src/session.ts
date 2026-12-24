/**
 * Un seul Firefox furtif Camoucat (identique à `sncfconnectscrapper`) gardé
 * « chaud » sur Google Flights.
 *
 * Architecture rapide & fiable :
 *  - Les recherches de vols (`search_flights`, `get_return_flights`), l'auto-
 *    complétion d'aéroports (`H028ib`) et le repli calendrier passent par des
 *    appels `fetch()` directs depuis la page chaude (cookies, consentement et
 *    empreinte TLS du navigateur), sans rechargement complet ni rendu DOM :
 *    ~60 ms pour les aéroports, ~0,7-1,5 s pour une recherche complète.
 *  - Les appels qui exigent le rendu navigateur ou le jeton BotGuard de la page
 *    (options de réservation `GetBookingResults`, sélecteur `GetCalendarPicker`,
 *    ou enregistrement vidéo WebM) ouvrent un onglet dédié dans le même contexte
 *    persistant puis le ferment.
 *  - Si Google déclenche un CAPTCHA (`/sorry`), la page est affichée pour que
 *    l'extension Firefox CapSolver le résolve automatiquement ; en cas d'échec
 *    ou sans clé, elle reste ouverte et un lien noVNC est renvoyé.
 */

import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Camoucat } from "camoucat";
import type { BrowserContext, Page } from "playwright-core";

import { capSolverApiKey, prepareCapsolverAddon } from "./capsolver-addon";

const HOME = "https://www.google.com/travel/flights?hl=en&curr=EUR";
const PAGE_LIFETIME_MS = 20 * 60_000;
const FETCH_TIMEOUT_MS = 25_000;
const VIEWPORT = { width: 1366, height: 800 };
const WINDOW = { width: 1366, height: 900 };
/** Requêtes SSR simultanées : 6 en parallèle = ~4-5 s pour un mois entier sans déclencher de limite. */
export const MAX_PARALLEL = 6;

export type Proxy = { server: string; username: string; password: string };

export class CaptchaRequired extends Error {
  readonly visibleInPage: boolean;

  constructor(reason?: string, visibleInPage = true) {
    super(
      reason
        ? `Google demande une vérification humaine (CAPTCHA) : ${reason}`
        : "Google demande une vérification humaine (CAPTCHA).",
    );
    this.visibleInPage = visibleInPage;
  }
}

type WizParams = { fsid: string; bl: string };

function isSorryUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname.startsWith("/sorry");
  } catch {
    return url.includes("/sorry/");
  }
}

function isConsentUrl(url: string): boolean {
  try {
    return new URL(url).hostname === "consent.google.com";
  } catch {
    return url.includes("consent.google.com");
  }
}

function looksLikeCaptchaHtml(html: string): boolean {
  return (
    html.includes("id=\"captcha-form\"") ||
    html.includes("www.google.com/sorry") ||
    html.includes("unusual traffic from your computer network")
  );
}

export class GoogleFlightsSession {
  private context?: BrowserContext;
  private page?: Page;
  private captchaPage?: Page;
  private proxy?: Proxy;
  private wiz?: WizParams;
  private solverEnabled = false;
  private loadedAt = 0;
  private broken = false;
  private reqId = Math.floor(100_000 + Math.random() * 800_000);
  private captchaSolving?: Promise<void>;
  private readonly running = new Set<Promise<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  private nextReqId(): string {
    this.reqId += 100_000;
    return String(this.reqId);
  }

  async close(): Promise<void> {
    const closing = this.context?.close().catch(() => {});
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.context = undefined;
    this.page = undefined;
    this.captchaPage = undefined;
    this.wiz = undefined;
    this.loadedAt = 0;
    this.broken = false;
  }

  private async idle(): Promise<void> {
    await Promise.all(this.running);
  }

  private async launch(proxy?: Proxy): Promise<void> {
    await this.idle();
    await this.close();
    this.proxy = proxy;
    const addon = await prepareCapsolverAddon();
    const apiKey = capSolverApiKey();
    console.log(
      `[google-flights] lancement de Camoucat (headless=false, DISPLAY=${process.env.DISPLAY ?? "(défaut)"}, capsolver=${Boolean(addon && apiKey)})`,
    );

    const profileDir = process.env.GOOGLE_FLIGHTS_PROFILE_DIR ?? join(tmpdir(), "google-flights-profile");
    await mkdir(profileDir, { recursive: true });

    const context = await Camoucat({
      persistent_context: true,
      user_data_dir: profileDir,
      headless: false,
      os: "windows",
      locale: "en-US",
      config: { timezone: "Europe/Paris" },
      window: [WINDOW.width, WINDOW.height],
      geoip: false,
      // uBlock Origin, joint par défaut à Camoucat, retient les requêtes plusieurs secondes au démarrage.
      exclude_addons: ["UBO"],
      ...(addon ? { addons: [addon] } : {}),
      ...(proxy ? { proxy, block_webrtc: true } : {}),
      i_know_what_im_doing: true,
      timeout: 30_000,
    });

    this.context = context;
    this.solverEnabled = Boolean(addon && apiKey);
    context.on("close", () => {
      if (this.context !== context) return;
      this.context = undefined;
      this.page = undefined;
      this.captchaPage = undefined;
      this.wiz = undefined;
      this.loadedAt = 0;
    });
  }

  private async ensureContext(proxy?: Proxy): Promise<BrowserContext> {
    if (!this.context || this.broken || JSON.stringify(proxy) !== JSON.stringify(this.proxy)) {
      await this.launch(proxy);
    }
    return this.context!;
  }

  /** Passe la page de consentement Google si affichée. */
  async passConsent(page: Page): Promise<void> {
    if (!isConsentUrl(page.url())) return;
    const reject = page.getByRole("button", { name: /Reject all|Tout refuser/i }).first();
    const accept = page.getByRole("button", { name: /Accept all|Tout accepter/i }).first();
    try {
      await reject.or(accept).first().waitFor({ state: "visible", timeout: 15_000 });
      if (await reject.isVisible().catch(() => false)) {
        await reject.click();
      } else {
        await accept.click();
      }
      await page.waitForURL(/\/travel\/flights/, { timeout: 25_000, waitUntil: "domcontentloaded" });
    } catch (error) {
      if (isSorryUrl(page.url())) await this.passCaptcha(page);
      else throw new Error(`Consentement Google impossible : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Laisse l'extension CapSolver résoudre un CAPTCHA `/sorry`, ou exige noVNC. */
  async passCaptcha(page: Page): Promise<void> {
    if (!isSorryUrl(page.url())) return;
    if (!this.solverEnabled) {
      throw new CaptchaRequired("clé CAPSOLVER_API_KEY absente ou extension introuvable.", true);
    }
    const timeoutSeconds = Math.max(15, Number(process.env.CAPSOLVER_TIMEOUT_SECONDS ?? "120") || 120);
    console.log(`[google-flights] CAPTCHA Google détecté : attente de CapSolver (${timeoutSeconds} s max)…`);
    try {
      await page.waitForURL((url) => !isSorryUrl(url.toString()), {
        timeout: timeoutSeconds * 1_000,
        waitUntil: "domcontentloaded",
      });
      console.log("[google-flights] CAPTCHA résolu par CapSolver.");
      if (isConsentUrl(page.url())) await this.passConsent(page);
    } catch {
      throw new CaptchaRequired(`CapSolver n'a pas résolu le CAPTCHA en ${timeoutSeconds} s.`, true);
    }
  }

  /** Résout un CAPTCHA déclenché lors d'un `fetch()` en ouvrant l'URL dans le navigateur visible. */
  private solveFetchCaptcha(targetUrl: string, proxy?: Proxy): Promise<void> {
    if (this.captchaSolving) return this.captchaSolving;
    const task = (async () => {
      const context = await this.ensureContext(proxy);
      const page = await context.newPage();
      let keepOpen = false;
      try {
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await this.passConsent(page);
        await this.passCaptcha(page);
        // Recharge aussi les paramètres WIZ si besoin après résolution.
        this.loadedAt = 0;
      } catch (error) {
        if (error instanceof CaptchaRequired) {
          if (this.captchaPage && !this.captchaPage.isClosed()) {
            await this.captchaPage.close().catch(() => {});
          }
          this.captchaPage = page;
          keepOpen = true;
          await page.bringToFront().catch(() => {});
        }
        throw error;
      } finally {
        if (!keepOpen && !page.isClosed()) await page.close().catch(() => {});
      }
    })().finally(() => {
      if (this.captchaSolving === task) this.captchaSolving = undefined;
    });
    this.captchaSolving = task;
    return task;
  }

  private async extractWiz(page: Page): Promise<WizParams> {
    const params = await page.evaluate(() => {
      const html = document.documentElement.innerHTML;
      const fsid = /"FdrFJe":"([^"]+)"/.exec(html)?.[1] ?? /f\.sid=([^&"']+)/.exec(html)?.[1] ?? "";
      const bl = /"cfb2h":"([^"]+)"/.exec(html)?.[1] ?? /bl=([^&"']+)/.exec(html)?.[1] ?? "";
      return { fsid, bl };
    });
    return params;
  }

  private async loadWarmPage(proxy?: Proxy): Promise<Page> {
    const context = await this.ensureContext(proxy);
    if (this.captchaSolving) await this.captchaSolving;
    // Si un onglet CAPTCHA est encore sur `/sorry`, inutile d'envoyer de nouvelles requêtes.
    if (this.captchaPage && !this.captchaPage.isClosed() && isSorryUrl(this.captchaPage.url())) {
      await this.captchaPage.bringToFront().catch(() => {});
      throw new CaptchaRequired("résolution en attente dans le navigateur.", true);
    }
    if (this.page && !this.page.isClosed() && this.wiz && Date.now() - this.loadedAt < PAGE_LIFETIME_MS) {
      return this.page;
    }

    await this.idle();
    if (!this.page || this.page.isClosed()) {
      this.page = context.pages().find((p) => !p.isClosed() && p !== this.captchaPage) ?? (await context.newPage());
    }
    const page = this.page;
    try {
      await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await this.passCaptcha(page);
      await this.passConsent(page);
      await this.passCaptcha(page);
      // Attend brièvement que les scripts WIZ soient injectés dans le DOM.
      let wiz = await this.extractWiz(page);
      if (!wiz.fsid || !wiz.bl) {
        await page.waitForTimeout(800);
        wiz = await this.extractWiz(page);
      }
      this.wiz = wiz;
      this.loadedAt = Date.now();
      return page;
    } catch (error) {
      if (error instanceof CaptchaRequired) {
        this.captchaPage = page;
        this.page = undefined;
        await page.bringToFront().catch(() => {});
        throw error;
      }
      await this.close();
      throw error;
    }
  }

  private async runInWarmPage<T>(proxy: Proxy | undefined, task: (page: Page, wiz: WizParams) => Promise<T>): Promise<T> {
    const { page, wiz } = await this.serialize(async () => {
      while (this.running.size >= MAX_PARALLEL) await Promise.race(this.running);
      const ready = await this.loadWarmPage(proxy);
      return { page: ready, wiz: this.wiz! };
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Google Flights ne répond pas : navigateur relancé au prochain appel.")),
        FETCH_TIMEOUT_MS + 5_000,
      );
    });

    const work = task(page, wiz);
    work.catch(() => {});
    const tracked: Promise<unknown> = work.then(() => {}, () => {}).then(() => this.running.delete(tracked));
    this.running.add(tracked);

    try {
      return await Promise.race([work, timeout]);
    } catch (error) {
      if (!(error instanceof CaptchaRequired) && this.page === page) {
        this.broken = true;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Récupère le HTML SSR d'une page Google Flights (`/travel/flights/search?...`)
   * via `fetch()` depuis la page chaude : ~0,6-1,5 s, sans rendu JS ni DOM.
   */
  async fetchHtml(path: string, proxy?: Proxy): Promise<{ status: number; url: string; html: string }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await this.runInWarmPage(proxy, async (page) =>
        page.evaluate(
          async ({ target, timeoutMs }) => {
            try {
              const res = await fetch(target, {
                credentials: "include",
                signal: AbortSignal.timeout(timeoutMs),
              });
              return { ok: true as const, status: res.status, url: res.url, html: await res.text() };
            } catch (error) {
              return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
            }
          },
          { target: path, timeoutMs: FETCH_TIMEOUT_MS },
        ),
      );

      if (!response.ok) {
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
          continue;
        }
        throw new Error(`Erreur réseau Google Flights : ${response.error}`);
      }

      if (isSorryUrl(response.url) || response.status === 429 || looksLikeCaptchaHtml(response.html)) {
        const fullUrl = response.url.startsWith("http") ? response.url : `https://www.google.com${path}`;
        await this.solveFetchCaptcha(fullUrl, proxy);
        continue;
      }
      if (isConsentUrl(response.url)) {
        this.loadedAt = 0;
        continue;
      }
      return { status: response.status, url: response.url, html: response.html };
    }
    throw new Error("Google Flights redirige encore après passage du consentement/CAPTCHA.");
  }

  /**
   * Variante ultra-légère de `fetchHtml` : extrait uniquement le bloc JSON `ds:1`
   * directement dans le navigateur (~60 Ko au lieu de ~2,3 Mo de HTML par appel),
   * ce qui accélère fortement `search_flights` et `price_calendar`.
   */
  async fetchDs1(path: string, proxy?: Proxy): Promise<{ status: number; url: string; ds1: any | null }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await this.runInWarmPage(proxy, async (page) =>
        page.evaluate(
          async ({ target, timeoutMs }) => {
            try {
              const res = await fetch(target, {
                credentials: "include",
                signal: AbortSignal.timeout(timeoutMs),
              });
              const html = await res.text();
              const captcha =
                html.includes('id="captcha-form"') ||
                html.includes("www.google.com/sorry") ||
                html.includes("unusual traffic from your computer network");
              let ds1Raw: string | null = null;
              if (!captcha && res.status < 400) {
                const marker = /AF_initDataCallback\(\{key:\s*'ds:1'[\s\S]*?data:/.exec(html);
                if (marker) {
                  const start = marker.index + marker[0].length;
                  let depth = 0;
                  let inString = false;
                  let escaped = false;
                  for (let i = start; i < html.length; i++) {
                    const ch = html[i];
                    if (inString) {
                      if (escaped) escaped = false;
                      else if (ch === "\\") escaped = true;
                      else if (ch === '"') inString = false;
                      continue;
                    }
                    if (ch === '"') inString = true;
                    else if (ch === "[") depth++;
                    else if (ch === "]") {
                      depth--;
                      if (depth === 0) {
                        ds1Raw = html.slice(start, i + 1);
                        break;
                      }
                    }
                  }
                }
              }
              return { ok: true as const, status: res.status, url: res.url, captcha, ds1Raw };
            } catch (error) {
              return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
            }
          },
          { target: path, timeoutMs: FETCH_TIMEOUT_MS },
        ),
      );

      if (!response.ok) {
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
          continue;
        }
        throw new Error(`Erreur réseau Google Flights : ${response.error}`);
      }

      if (isSorryUrl(response.url) || response.status === 429 || response.captcha) {
        const fullUrl = response.url.startsWith("http") ? response.url : `https://www.google.com${path}`;
        await this.solveFetchCaptcha(fullUrl, proxy);
        continue;
      }
      if (isConsentUrl(response.url)) {
        this.loadedAt = 0;
        continue;
      }

      let ds1: any | null = null;
      if (response.ds1Raw) {
        try {
          ds1 = JSON.parse(response.ds1Raw);
        } catch {
          ds1 = null;
        }
      }
      return { status: response.status, url: response.url, ds1 };
    }
    throw new Error("Google Flights redirige encore après passage du consentement/CAPTCHA.");
  }

  /**
   * Appelle un endpoint `batchexecute` léger (ex. `H028ib` pour les aéroports)
   * directement depuis la page chaude (~60 ms).
   */
  async batchexecute(
    rpcId: string,
    payloadJson: string,
    currency = "EUR",
    proxy?: Proxy,
    language = "en",
  ): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const reqId = this.nextReqId();
      const response = await this.runInWarmPage(proxy, async (page, wiz) =>
        page.evaluate(
          async ({ rpcId, payloadJson, currency, language, fsid, bl, reqId, timeoutMs }) => {
            try {
              const qs = new URLSearchParams({
                rpcids: rpcId,
                "source-path": "/travel/flights",
                ...(fsid ? { "f.sid": fsid } : {}),
                ...(bl ? { bl } : {}),
                hl: language,
                "soc-app": "162",
                "soc-platform": "1",
                "soc-device": "1",
                _reqid: reqId,
                rt: "c",
              });
              const locale = language === "fr" ? "fr-FR" : "en-US";
              const body = `f.req=${encodeURIComponent(JSON.stringify([[[rpcId, payloadJson, null, "generic"]]]))}&`;
              const res = await fetch(`/_/FlightsFrontendUi/data/batchexecute?${qs}`, {
                method: "POST",
                credentials: "include",
                headers: {
                  "content-type": "application/x-www-form-urlencoded;charset=utf-8",
                  "x-same-domain": "1",
                  "x-goog-ext-259736195-jspb": JSON.stringify([
                    locale,
                    "FR",
                    currency,
                    1,
                    null,
                    [-60],
                    null,
                    null,
                    1,
                    [],
                  ]),
                },
                body,
                signal: AbortSignal.timeout(timeoutMs),
              });
              return { ok: true as const, status: res.status, url: res.url, text: await res.text() };
            } catch (error) {
              return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
            }
          },
          { rpcId, payloadJson, currency, language, fsid: wiz.fsid, bl: wiz.bl, reqId, timeoutMs: FETCH_TIMEOUT_MS },
        ),
      );

      if (!response.ok) {
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
          continue;
        }
        throw new Error(`Erreur réseau Google Flights (${rpcId}) : ${response.error}`);
      }

      if (isSorryUrl(response.url) || response.status === 429 || looksLikeCaptchaHtml(response.text)) {
        await this.solveFetchCaptcha(HOME, proxy);
        continue;
      }
      if (isConsentUrl(response.url)) {
        this.loadedAt = 0;
        continue;
      }
      if (response.status >= 400) {
        if (attempt === 0) {
          this.loadedAt = 0;
          continue;
        }
        throw new Error(`Google Flights (${rpcId}) a répondu ${response.status}.`);
      }
      return response.text;
    }
    throw new Error(`Appel Google Flights (${rpcId}) impossible.`);
  }

  /**
   * Ouvre un onglet dédié dans le même contexte Camoucat (cookies partagés),
   * avec enregistrement vidéo WebM facultatif. Utilisé pour `video: true`,
   * `GetCalendarPicker` et `GetBookingResults`.
   */
  async withPage<T>(
    proxy: Proxy | undefined,
    video: boolean,
    task: (page: Page) => Promise<T>,
  ): Promise<{ value: T; video: Buffer | null }> {
    // S'assure que le contexte et le consentement sont prêts avant d'ouvrir l'onglet.
    const context = await this.serialize(async () => {
      await this.loadWarmPage(proxy);
      return this.context!;
    });

    const page = await context.newPage();
    let keepOpen = false;
    let recording = false;
    const directory = video ? await mkdtemp(join(tmpdir(), "gflights-video-")) : null;
    const videoPath = directory ? join(directory, "video.webm") : null;

    let value: T | undefined;
    let failure: unknown;
    try {
      if (videoPath) {
        try {
          await page.screencast.start({ path: videoPath, size: VIEWPORT });
          recording = true;
        } catch (error) {
          console.warn(
            `[google-flights] enregistrement vidéo impossible : ${error instanceof Error ? error.message : error}`,
          );
        }
      }
      value = await task(page);
    } catch (error) {
      if (error instanceof CaptchaRequired) {
        if (this.captchaPage && !this.captchaPage.isClosed()) {
          await this.captchaPage.close().catch(() => {});
        }
        this.captchaPage = page;
        keepOpen = true;
        await page.bringToFront().catch(() => {});
      }
      failure = error;
    } finally {
      if (recording) {
        await page.screencast.stop().catch(() => {});
      }
      if (!keepOpen && !page.isClosed()) {
        await page.close().catch(() => {});
      }
    }

    const recordingBytes = recording && videoPath ? await readFile(videoPath).catch(() => null) : null;
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    if (failure !== undefined) throw failure;
    return { value: value as T, video: recordingBytes };
  }

  /** Charge une URL Google Flights dans un onglet et passe consentement + CAPTCHA. */
  async loadUrl(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await this.passCaptcha(page);
    if (isConsentUrl(page.url())) {
      await this.passConsent(page);
      await this.passCaptcha(page);
    }
  }
}
