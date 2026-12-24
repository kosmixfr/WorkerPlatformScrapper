/**
 * Un seul Firefox furtif (Camoucat, ex-Camoufox) gardé « chaud » sur sncf-connect.com.
 *
 * Camoucat fournit un Firefox patché avec une empreinte cohérente (OS, écran,
 * polices, WebGL, fuseau, langue) sans surcharge CDP. Les appels à l'API interne
 * du site partent de la page elle-même : ils portent ses cookies, sa clé
 * publique `x-bff-key` (relevée au chargement, jamais écrite dans le code) et
 * passent par la protection DataDome comme ceux du site.
 *
 * L'extension Firefox CapSolver est installée dans le navigateur et configurée
 * avec `CAPSOLVER_API_KEY`. Les challenges DataDome rencontrés par le worker sont
 * résolus dans le navigateur lui-même (`src/datadome-browser.ts`) : même IP,
 * même empreinte, mêmes cookies. L'API CapSolver (`DatadomeSliderTask`) ne sert
 * que de repli lorsqu'un proxy public dédié est fourni (`CAPSOLVER_PROXY`), car
 * la chaîne de proxys interne de la plateforme n'est pas joignable depuis ses
 * serveurs. En cas d'échec, le blocage est signalé et la page reste ouverte pour
 * une résolution à la main via noVNC (`src/captcha.ts`).
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Camoucat } from "camoucat";
import type { BrowserContext, Page, Response } from "playwright-core";

import { prepareCapsolverAddon } from "./capsolver-addon";
import {
  capSolverApiKey,
  capSolverExternalProxy,
  capSolverProxy,
  isPublicProxy,
  parseDataDomeCookie,
  solveDataDome,
} from "./capsolver";
import { extractChallengeUrl, isBannedChallenge, isChallengeUrl, isDataDomeChallenge } from "./datadome";
import { solveDataDomeInBrowser } from "./datadome-browser";

const HOME = "https://www.sncf-connect.com/";
const PAGE_LIFETIME_MS = 15 * 60_000;
/** Taille de la vidéo enregistrée (la fenêtre, elle, n'est pas bridée : voir `launch`). */
const VIEWPORT = { width: 1366, height: 800 };
/** Écran virtuel de Xvfb (voir start.sh) : la fenêtre du navigateur y tient sans émulation. */
const WINDOW = { width: 1366, height: 900 };
/** Requêtes simultanées : au-delà, le risque de CAPTCHA augmente pour un gain faible. */
export const MAX_PARALLEL = 3;
const HEADERS = ["x-bff-key", "x-client-channel", "x-client-app-id", "x-api-env", "x-market-locale"];
const CAPTCHA_HOST_SUFFIXES = ["captcha-delivery.com", "datado.me"];

export type Proxy = { server: string; username: string; password: string };

export class CaptchaRequired extends Error {
  readonly visibleInPage: boolean;

  constructor(reason?: string, visibleInPage = true) {
    super(
      reason
        ? `SNCF Connect demande une vérification (CAPTCHA DataDome) : ${reason}.`
        : "SNCF Connect demande une vérification (CAPTCHA DataDome).",
    );
    this.visibleInPage = visibleInPage;
  }
}

/** Signal interne : DataDome bloque directement l'IP sans challenge à résoudre. */
class HardBlockError extends Error {}

function isCaptchaUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return CAPTCHA_HOST_SUFFIXES.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function hasCaptchaFrame(page: Page): boolean {
  return page.frames().some((frame) => isCaptchaUrl(frame.url()));
}

export class SncfSession {
  private context?: BrowserContext;
  private page?: Page;
  private proxy?: Proxy;
  private headers?: Record<string, string>;
  private loadedAt = 0;
  private blocked = false;
  /** Une requête a échoué ou figé : le prochain appel repart d'un navigateur neuf. */
  private broken = false;
  private seenCaptchaUrl?: string;
  /** Un seul appel CapSolver à la fois, partagé par les requêtes qui rencontrent le même CAPTCHA. */
  private captchaSolving?: Promise<void>;
  private readonly running = new Set<Promise<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Un seul enregistrement vidéo à la fois sur la page partagée. */
  private videoQueue: Promise<unknown> = Promise.resolve();

  /** Une seule page : son ouverture et le départ des requêtes se font un par un. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    // Un navigateur figé peut ne jamais confirmer sa fermeture : on n'attend pas plus de 5 s.
    const closing = this.context?.close().catch(() => {});
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.context = undefined;
    this.page = undefined;
    this.headers = undefined;
    this.seenCaptchaUrl = undefined;
    this.broken = false;
  }

  /** À attendre avant de recharger ou de relancer : cela couperait les requêtes en cours. */
  private async idle(): Promise<void> {
    await Promise.all(this.running);
  }

  private async launch(proxy?: Proxy): Promise<void> {
    await this.idle();
    await this.close();
    this.proxy = proxy;
    this.blocked = false;
    const addon = await prepareCapsolverAddon();
    const apiKey = capSolverApiKey();
    // Camoucat fournit son propre Firefox furtif (téléchargé et mis en cache dans
    // ~/.cache/camoucat) : empreinte cohérente annonçant Windows depuis Linux,
    // sans surcharge CDP détectable. Le fuseau et la langue sont fixés sur la
    // France ; on renonce au géo-IP automatique du paquet pour ne pas dépendre
    // d'une requête via le proxy, et on bloque WebRTC quand un proxy est utilisé.
    const context = await Camoucat({
      persistent_context: true,
      user_data_dir: process.env.SNCF_PROFILE_DIR ?? "/tmp/sncf-profile",
      headless: false,
      os: "windows",
      locale: "fr-FR",
      config: { timezone: "Europe/Paris" },
      window: [WINDOW.width, WINDOW.height],
      geoip: false,
      // uBlock Origin, joint par défaut, retient toutes les requêtes de la page
      // pendant 5 s ou plus à chaque lancement, le temps de charger ses filtres.
      exclude_addons: ["UBO"],
      ...(addon ? { addons: [addon] } : {}),
      // CapSolver n'accepte que certains user-agents Firefox pour DataDome
      // (Firefox 155 dans sa documentation) : on aligne la version annoncée.
      ...(apiKey ? { ff_version: process.env.CAPSOLVER_FF_VERSION ?? "155" } : {}),
      ...(proxy ? { proxy, block_webrtc: true } : {}),
      // Configuration volontairement figée sur la France, indépendamment du proxy.
      i_know_what_im_doing: true,
      timeout: 30_000,
    });
    this.context = context;
    context.on("close", () => {
      // La fermeture tardive d'un ancien navigateur ne doit pas effacer le nouveau.
      if (this.context !== context) return;
      this.context = undefined;
      this.page = undefined;
    });
  }

  /** Ouvre la page ; après un échec autre qu'un CAPTCHA, l'appel suivant repart d'un navigateur neuf. */
  private async open(proxy?: Proxy): Promise<Page> {
    try {
      return await this.load(proxy);
    } catch (error) {
      if (!(error instanceof CaptchaRequired)) await this.close();
      throw error;
    }
  }

  /** Cherche l'URL du challenge DataDome, en laissant le temps à la page de l'afficher. */
  private async findCaptchaUrl(page: Page, text?: string, waitMs = 5_000): Promise<string | undefined> {
    const currentUrl = page.url();
    const referer = currentUrl && /^https?:/i.test(currentUrl) && !isChallengeUrl(currentUrl) ? currentUrl : HOME;
    let fallbackCookie: string | undefined;
    let cookieRead = false;
    const from = async (source?: string): Promise<string | undefined> => {
      if (!source) return undefined;
      if (!cookieRead) {
        cookieRead = true;
        fallbackCookie = (await this.context?.cookies(HOME).catch(() => []))?.find(
          (cookie) => cookie.name === "datadome",
        )?.value;
      }
      return extractChallengeUrl(source, referer, fallbackCookie);
    };
    const direct = () =>
      [this.seenCaptchaUrl, page.url(), ...page.frames().map((frame) => frame.url())].find(
        (url) => url && isChallengeUrl(url),
      );
    const initial = (await from(text)) ?? (await from(await page.content().catch(() => ""))) ?? direct();
    if (initial) return initial.startsWith("//") ? `https:${initial}` : initial;
    const deadline = Date.now() + waitMs;
    let lastContentCheck = Date.now();
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const found = direct();
      if (found) return found.startsWith("//") ? `https:${found}` : found;
      if (Date.now() - lastContentCheck >= 500) {
        lastContentCheck = Date.now();
        const built = await from(await page.content().catch(() => ""));
        if (built) return built;
      }
    }
    return undefined;
  }

  private solveCaptcha(page: Page, text?: string, knownUrl?: string): Promise<void> {
    if (this.captchaSolving) return this.captchaSolving;
    const task: Promise<void> = this.runSolver(page, text, knownUrl).finally(() => {
      if (this.captchaSolving === task) this.captchaSolving = undefined;
    });
    this.captchaSolving = task;
    return task;
  }

  /** Injecte le cookie `datadome` résolu sur tout `.sncf-connect.com` et force un rechargement. */
  private async applySolvedCookie(cookie: string): Promise<void> {
    const { name, value } = parseDataDomeCookie(cookie);
    if (!value) throw new Error("cookie DataDome vide.");
    if (!this.context) throw new Error("Navigateur fermé pendant la résolution du CAPTCHA.");
    // Un ancien cookie DataDome invalide ne doit pas rester en parallèle du nouveau.
    await this.context.clearCookies({ name }).catch(() => {});
    // Le cookie doit couvrir `.sncf-connect.com` : un cookie limité à l'hôte
    // `www` (pourtant renvoyé par `url`) laisse DataDome redemander un challenge.
    await this.context.addCookies([
      { name, value, domain: ".sncf-connect.com", path: "/", secure: true, sameSite: "Lax" },
    ]);
    // Laisse le temps au navigateur et à DataDome d'enregistrer le cookie résolu.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    if (process.env.SNCF_DEBUG) {
      const cookies = (await this.context.cookies(HOME)).filter((item) => item.name === "datadome");
      console.log(
        "[sncf-debug] solved",
        "rawLen",
        cookie.length,
        "parsed",
        name,
        value.length,
        "cookies",
        cookies.map((item) => `${item.domain}|${item.value.length}|${item.value === value}`).join(","),
      );
    }
    this.blocked = false;
    this.loadedAt = 0;
    this.headers = undefined;
    this.seenCaptchaUrl = undefined;
  }

  private async runSolver(page: Page, text?: string, knownUrl?: string): Promise<void> {
    const apiKey = capSolverApiKey();
    const proxy = this.proxy;
    const fail = async (reason: string): Promise<never> => {
      this.blocked = true;
      this.headers = undefined;
      await page.bringToFront().catch(() => {});
      const visible = hasCaptchaFrame(page) || isChallengeUrl(page.url());
      throw new CaptchaRequired(reason, visible);
    };
    try {
      const captchaUrl = knownUrl ?? (await this.findCaptchaUrl(page, text));
      if (!captchaUrl) return fail("URL du challenge DataDome introuvable");
      if (/[?&]t=bv(?:&|$)/.test(captchaUrl) || (text && isBannedChallenge(text))) {
        return fail("adresse IP bloquée par DataDome (t=bv), changez de proxy");
      }

      const solveViaApi = async (): Promise<string> => {
        if (!apiKey) throw new Error("clé CAPSOLVER_API_KEY absente");
        const external = capSolverExternalProxy();
        if (!external && !proxy) throw new Error("aucun proxy pour CapSolver (définissez CAPSOLVER_PROXY)");
        const taskProxy = external
          ? capSolverProxy({ server: external, username: "", password: "" })
          : capSolverProxy(proxy!);
        const userAgent = await page.evaluate(() => navigator.userAgent);
        const content = await page.content().catch(() => "");
        const isChallengeHtml = (source?: string) =>
          !!source && /var\s+dd\s*=\s*\{|captcha-delivery\.com\/(?:interstitial|captcha)\//.test(source);
        const html = [text, content].find(isChallengeHtml);
        if (process.env.SNCF_DEBUG) {
          console.log("[sncf-debug] capsolver fallback", captchaUrl.slice(0, 110), "htmlLen", html?.length);
        }
        return solveDataDome({
          apiKey: apiKey!,
          captchaUrl,
          websiteURL: HOME,
          userAgent,
          proxy: taskProxy,
          html,
        });
      };

      const solveViaBrowser = async (): Promise<void> => {
        if (process.env.SNCF_CAPTCHA_BROWSER === "0") return;
        const timeoutEnv = Number(process.env.SNCF_CAPTCHA_TIMEOUT_MS);
        const timeoutMs = Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : 75_000;
        const result = await solveDataDomeInBrowser(page, { challengeUrl: captchaUrl, timeoutMs, attempts: 3 });
        if (process.env.SNCF_DEBUG) {
          console.log(
            "[sncf-debug] datadome-browser",
            result.status,
            result.detail,
            "cookieLen",
            result.cookie?.length,
            "setCookieLen",
            result.setCookie?.length,
          );
        }
        if (result.status === "passed") {
          const raw = result.setCookie ?? result.cookie;
          if (!raw) throw new Error("le solveur navigateur n'a pas récupéré de cookie DataDome.");
          await this.applySolvedCookie(raw);
          return;
        }
        if (result.status === "hard_block") {
          throw new HardBlockError(result.detail ?? "IP bloquée sans challenge");
        }
        const external = capSolverExternalProxy();
        const canFallback = !!apiKey && (!!external || (!!proxy && isPublicProxy(proxy.server)));
        if (!canFallback) {
          throw new Error(
            `résolution navigateur échouée (${result.detail ?? result.status}) ; ` +
              "repli CapSolver ignoré car la chaîne de proxys interne de la plateforme n'est pas joignable depuis ses serveurs " +
              "(définissez CAPSOLVER_PROXY avec un proxy public identique pour activer le repli API)",
          );
        }
        const cookie = await solveViaApi();
        await this.applySolvedCookie(cookie);
      };

      const browserEnabled = process.env.SNCF_CAPTCHA_BROWSER !== "0";
      if (browserEnabled) {
        try {
          await solveViaBrowser();
          return;
        } catch (error) {
          if (error instanceof HardBlockError) {
            return fail(`adresse IP bloquée par DataDome (${error.message}), changez de proxy`);
          }
          if (error instanceof CaptchaRequired) throw error;
          return fail(error instanceof Error ? error.message : String(error));
        }
      }

      // Mode API direct (SNCF_CAPTCHA_BROWSER=0) : CapSolver n'est appelable
      // qu'avec un proxy public, sinon son serveur ne peut pas se connecter.
      const external = capSolverExternalProxy();
      if (!apiKey) return fail("clé CAPSOLVER_API_KEY absente");
      if (!external && !proxy) return fail("aucun proxy (CapSolver exige un proxy public joignable)");
      if (!external && (!proxy || !isPublicProxy(proxy.server))) {
        return fail(
          "proxy interne de la plateforme non joignable par CapSolver (définissez CAPSOLVER_PROXY avec un proxy public)",
        );
      }
      try {
        const cookie = await solveViaApi();
        await this.applySolvedCookie(cookie);
      } catch (error) {
        if (error instanceof CaptchaRequired) throw error;
        return fail(`échec de CapSolver : ${error instanceof Error ? error.message : String(error)}`);
      }
    } catch (error) {
      if (error instanceof CaptchaRequired) throw error;
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Exécute `task` en filmant la page (WebM) ; les appels vidéo passent un par un.
   * Si l'enregistrement échoue, la tâche continue et `video` vaut `null`.
   */
  async withVideo<T>(
    proxy: Proxy | undefined,
    task: () => Promise<T>,
  ): Promise<{ value: T; video: Buffer | null }> {
    const previous = this.videoQueue;
    let release!: () => void;
    this.videoQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const page = await this.open(proxy);
      const directory = await mkdtemp(join(tmpdir(), "sncf-video-"));
      const path = join(directory, "video.webm");
      let started = false;
      let value: T | undefined;
      let failure: unknown;
      try {
        try {
          await page.screencast.start({ path, size: VIEWPORT });
          started = true;
        } catch (error) {
          console.warn(
            `[sncf-connect] enregistrement vidéo impossible : ${error instanceof Error ? error.message : error}`,
          );
        }
        try {
          value = await task();
        } catch (error) {
          failure = error;
        }
      } finally {
        if (started) await page.screencast.stop().catch(() => {});
      }
      const video = started ? await readFile(path).catch(() => null) : null;
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      if (failure !== undefined) throw failure;
      return { value: value as T, video };
    } finally {
      release();
    }
  }

  private async load(proxy?: Proxy): Promise<Page> {
    if (!this.context || this.broken || JSON.stringify(proxy) !== JSON.stringify(this.proxy)) await this.launch(proxy);
    if (this.captchaSolving) await this.captchaSolving;
    if (this.page && !this.page.isClosed()) {
      // CAPTCHA affiché et pas encore résolu : on laisse la page en place.
      if (this.blocked && hasCaptchaFrame(this.page)) {
        throw new CaptchaRequired();
      }
      // Après un CAPTCHA résolu à la main, on ne recharge pas immédiatement.
      const fresh = this.blocked || Date.now() - this.loadedAt < PAGE_LIFETIME_MS;
      if (this.headers && fresh) return this.page;
    }
    await this.idle();

    if (!this.page || this.page.isClosed()) {
      // Le contexte persistant arrive avec un onglet déjà ouvert : on le réutilise.
      this.page = this.context!.pages().find((page) => !page.isClosed()) ?? (await this.context!.newPage());
      this.page.on("request", (request) => {
        const url = request.url();
        if (isChallengeUrl(url)) this.seenCaptchaUrl = url;
        const sent = request.headers();
        if (url.includes("/bff/api/") && sent["x-bff-key"]) {
          this.headers = Object.fromEntries(HEADERS.flatMap((name) => (sent[name] ? [[name, sent[name]]] : [])));
        }
      });
    }
    const page = this.page;
    for (let solved = 0; ; solved++) {
      this.headers = undefined;
      this.seenCaptchaUrl = undefined;
      const ready = page
        .waitForRequest((request) => request.url().includes("/bff/api/") && "x-bff-key" in request.headers(), {
          timeout: 20_000,
        })
        .then(() => true, () => false);
      let response: Response | null = null;
      let failure: unknown;
      try {
        response = await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 20_000 });
      } catch (error) {
        // i.js (captcha-delivery.com) peut retarder DOMContentLoaded : le contenu est inspecté plus bas.
        failure = error;
      }
      const status = response?.status();
      const hint = response && status && status >= 400 ? await response.text().catch(() => undefined) : undefined;
      const challenge = await this.findCaptchaUrl(page, hint, 0);
      if (process.env.SNCF_DEBUG) {
        console.log(
          "[sncf-debug] load",
          "solved=" + solved,
          "status=" + status,
          "failure=" + (failure instanceof Error ? failure.message : failure),
          "url=" + page.url(),
          "hintLen=" + hint?.length,
          "challenge=" + (challenge ? challenge.slice(0, 110) : undefined),
          "frames=" + page.frames().map((frame) => frame.url().slice(0, 60)).join("|"),
        );
      }
      if (challenge) {
        this.blocked = true;
        this.headers = undefined;
        if (solved >= 2) throw new Error("SNCF Connect demande encore un CAPTCHA après résolution.");
        await this.solveCaptcha(page, hint, challenge);
        continue;
      }
      if (!failure && (status === undefined || status < 400)) {
        if ((await ready) && this.headers) {
          this.loadedAt = Date.now();
          this.blocked = false;
          return page;
        }
        // L'application n'a pas émis sa requête initiale : un challenge a pu être injecté après coup.
        const later = await this.findCaptchaUrl(page, undefined, 3_000);
        if (later) {
          this.blocked = true;
          this.headers = undefined;
          if (solved >= 2) throw new Error("SNCF Connect demande encore un CAPTCHA après résolution.");
          await this.solveCaptcha(page, undefined, later);
          continue;
        }
        throw new Error("SNCF Connect n'a pas chargé son application (aucune requête de l'application).");
      }
      // Statut d'erreur (403 DataDome) ou délai dépassé : laisser à i.js le temps d'afficher l'iframe.
      const lateChallenge = await this.findCaptchaUrl(page, hint, 4_000);
      if (lateChallenge) {
        this.blocked = true;
        this.headers = undefined;
        if (solved >= 2) throw new Error("SNCF Connect demande encore un CAPTCHA après résolution.");
        await this.solveCaptcha(page, hint, lateChallenge);
        continue;
      }
      if ((await ready) && this.headers) {
        this.loadedAt = Date.now();
        this.blocked = false;
        return page;
      }
      if (failure) {
        throw new Error(
          `SNCF Connect n'a pas chargé son application : ${failure instanceof Error ? failure.message : String(failure)}`,
        );
      }
      throw new Error(`SNCF Connect n'a pas chargé son application (statut ${status ?? "inconnu"}).`);
    }
  }

  /** Lance la requête depuis la page ; une page figée ne doit pas bloquer les appels suivants. */
  private async send(
    page: Page,
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number; text: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("SNCF Connect ne répond pas : navigateur relancé, réessayez.")), 25_000);
    });
    const call = page.evaluate(
      async ({ path, headers, body }) => {
        const response = await fetch(path, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", ...headers },
          body,
          signal: AbortSignal.timeout(20_000),
        });
        return { status: response.status, text: await response.text() };
      },
      { path, headers, body: JSON.stringify(body) },
    );
    call.catch(() => {});
    try {
      return await Promise.race([call, late]);
    } catch (error) {
      // Seulement si la page n'a pas déjà été remplacée.
      if (this.page === page) this.broken = true;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Attend une place et une page prête, puis lance la requête sans attendre sa réponse. */
  private start(path: string, body: unknown, proxy?: Proxy) {
    return this.serialize(async () => {
      while (this.running.size >= MAX_PARALLEL) await Promise.race(this.running);
      const page = await this.open(proxy);
      const response = this.send(page, path, this.headers!, body);
      const settled: Promise<unknown> = response.then(() => {}, () => {}).then(() => this.running.delete(settled));
      this.running.add(settled);
      return { page, response, loadedAt: this.loadedAt };
    });
  }

  /** POST JSON vers l'API interne ; renvoie la réponse décodée. */
  async post(path: string, body: unknown, proxy?: Proxy): Promise<any> {
    let captchas = 0;
    let retries = 0;
    for (;;) {
      const { page, response, loadedAt } = await this.start(path, body, proxy);
      const { status, text } = await response;
      if (status === 200) {
        this.blocked = false;
        return JSON.parse(text);
      }
      if (status === 403 && isDataDomeChallenge(text)) {
        if (this.loadedAt !== loadedAt) {
          // Une autre requête a déjà résolu le CAPTCHA et rechargé la page.
          if (retries++ < 3) continue;
          throw new Error("SNCF Connect demande encore un CAPTCHA.");
        }
        this.blocked = true;
        this.headers = undefined;
        if (captchas++ >= 2) {
          throw new CaptchaRequired("DataDome demande encore un CAPTCHA après résolution.", hasCaptchaFrame(page));
        }
        await this.solveCaptcha(page, text);
        continue;
      }
      // Session expirée ou clé renouvelée : un rechargement, une fois, même pour plusieurs requêtes.
      if ((status === 401 || status === 403) && retries++ === 0) {
        if (this.loadedAt === loadedAt) this.loadedAt = 0;
        this.blocked = false;
        continue;
      }
      throw new Error(`SNCF Connect a répondu ${status} : ${text.slice(0, 200)}`);
    }
  }
}
