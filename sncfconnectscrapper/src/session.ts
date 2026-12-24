/**
 * Un seul Chromium (Patchright) gardé « chaud » sur sncf-connect.com.
 *
 * Les appels à l'API interne du site partent de la page elle-même : ils portent
 * ses cookies, sa clé publique `x-bff-key` (relevée au chargement, jamais écrite
 * dans le code) et passent par la protection DataDome comme ceux du site. Un
 * CAPTCHA DataDome est résolu par CapSolver (`CAPSOLVER_API_KEY`), dont le cookie
 * est réinjecté dans le navigateur ; sans clé ou sans proxy, la page reste
 * ouverte pour une résolution à la main via noVNC.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "patchright";

import { capSolverProxy, parseDataDomeCookie, solveDataDome } from "./capsolver";

const HOME = "https://www.sncf-connect.com/";
const PAGE_LIFETIME_MS = 15 * 60_000;
/** Taille de la vidéo enregistrée (la fenêtre, elle, n'est pas bridée : voir `launch`). */
const VIEWPORT = { width: 1366, height: 800 };
/** Écran virtuel de Xvfb (voir start.sh) : la fenêtre du navigateur y tient sans émulation. */
const WINDOW = { width: 1366, height: 900 };
/** Requêtes simultanées : au-delà, le risque de CAPTCHA augmente pour un gain faible. */
export const MAX_PARALLEL = 3;
const HEADERS = ["x-bff-key", "x-client-channel", "x-client-app-id", "x-api-env", "x-market-locale"];
const ACCEPT_LANGUAGE = "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7";
/**
 * CapSolver n'accepte que certains user-agents (Windows/macOS). Le navigateur, lui, tourne
 * sous Linux : on annonce Windows, mais partout à la fois (voir `spoofWindowsIdentity`).
 */
const WINDOWS_PLATFORM = "(Windows NT 10.0; Win64; x64)";

export type Proxy = { server: string; username: string; password: string };

export class CaptchaRequired extends Error {
  constructor(reason?: string) {
    super(
      reason
        ? `SNCF Connect demande une vérification (CAPTCHA DataDome) : ${reason}.`
        : "SNCF Connect demande une vérification (CAPTCHA DataDome).",
    );
  }
}

/** Retrouve l'URL du challenge DataDome dans un texte, une page ou une requête. */
function extractCaptchaUrl(text: string): string | undefined {
  const normalised = text.replace(/\\u002[fF]/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const match = normalised.match(/(https?:)?\/\/[^\s"'<>\\]*captcha-delivery\.com[^\s"'<>\\]*/);
  const url = match?.[0].replace(/[),.]+$/, "");
  return url?.startsWith("//") ? `https:${url}` : url;
}

/**
 * Annonce Windows depuis un Chrome Linux, avec la même valeur partout : user-agent, `navigator.platform`
 * (`Win32`) et indices client (`sec-ch-ua-platform`). Un écart entre ces trois valeurs est un signal
 * de détection ; un seul appel CDP les règle ensemble, sans modifier le JavaScript de la page.
 * Renvoie le user-agent annoncé, qui doit être celui du CAPTCHA résolu par CapSolver.
 */
async function spoofWindowsIdentity(context: BrowserContext, page: Page): Promise<string> {
  // La session CDP doit rester ouverte : fermée, elle annulerait la surcharge.
  const cdp = await context.newCDPSession(page);
  const { product, userAgent } = await cdp.send("Browser.getVersion");
  const fullVersion = product.split("/")[1]; // ex. 156.0.8078.4, celle du navigateur réel
  const major = fullVersion.split(".")[0];
  const windowsUserAgent = userAgent.replace(/\([^)]*\)/, WINDOWS_PLATFORM);
  await cdp.send("Emulation.setUserAgentOverride", {
    userAgent: windowsUserAgent,
    acceptLanguage: ACCEPT_LANGUAGE,
    platform: "Win32",
    // Indices client (navigator.userAgentData, sec-ch-ua*) : sans eux, Chrome les envoie vides.
    userAgentMetadata: {
      brands: [
        { brand: "Not:A-Brand", version: "8" },
        { brand: "Chromium", version: major },
        { brand: "Google Chrome", version: major },
      ],
      fullVersionList: [
        { brand: "Not:A-Brand", version: "8.0.0.0" },
        { brand: "Chromium", version: fullVersion },
        { brand: "Google Chrome", version: fullVersion },
      ],
      platform: "Windows",
      platformVersion: "10.0.0",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      wow64: false,
    },
  });
  return windowsUserAgent;
}

export class SncfSession {
  private context?: BrowserContext;
  private page?: Page;
  private proxy?: Proxy;
  /** User-agent annoncé par la page courante. */
  private userAgent?: string;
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
    this.userAgent = undefined;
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
    const context = await chromium.launchPersistentContext(process.env.SNCF_PROFILE_DIR ?? "/tmp/sncf-profile", {
      timeout: 30_000,
      // Google Chrome installé dans l'image, et non le Chromium de Patchright : son marque « Chromium » seul
      // ne se voit pas chez les vrais utilisateurs, qui ont « Google Chrome » dans sec-ch-ua.
      channel: "chrome",
      headless: false,
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      // Pas de `viewport` forcé : une page dont la taille égale celle de l'écran trahit l'émulation.
      viewport: null,
      args: [
        "--disable-dev-shm-usage",
        `--window-size=${WINDOW.width},${WINDOW.height}`,
        // Sans GPU, Chrome désactive WebGL, et son absence est un signal de bot ; SwiftShader le rétablit.
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        // Évite que WebRTC révèle l'IP réelle du conteneur quand le trafic passe par un proxy.
        ...(proxy ? ["--webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
      ],
      ...(proxy ? { proxy } : {}),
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
  private async findCaptchaUrl(page: Page, text?: string): Promise<string | undefined> {
    if (text) {
      const found = extractCaptchaUrl(text);
      if (found) return found;
    }
    const deadline = Date.now() + 5_000;
    let lastContentCheck = 0;
    while (Date.now() < deadline) {
      const direct = [this.seenCaptchaUrl, page.url(), ...page.frames().map((frame) => frame.url())].find((url) =>
        url?.includes("captcha-delivery"),
      );
      if (direct) return direct;
      if (Date.now() - lastContentCheck > 500) {
        lastContentCheck = Date.now();
        const found = extractCaptchaUrl(await page.content().catch(() => ""));
        if (found) return found;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return extractCaptchaUrl(await page.content().catch(() => ""));
  }

  private solveCaptcha(page: Page, text?: string): Promise<void> {
    if (this.captchaSolving) return this.captchaSolving;
    const task: Promise<void> = this.runSolver(page, text).finally(() => {
      if (this.captchaSolving === task) this.captchaSolving = undefined;
    });
    this.captchaSolving = task;
    return task;
  }

  private async runSolver(page: Page, text?: string): Promise<void> {
    const apiKey = process.env.CAPSOLVER_API_KEY?.trim();
    const proxy = this.proxy;
    const fail = async (reason: string): Promise<never> => {
      this.blocked = true;
      this.headers = undefined;
      await page.bringToFront().catch(() => {});
      throw new CaptchaRequired(reason);
    };
    if (!apiKey) return fail("clé CAPSOLVER_API_KEY absente");
    if (!proxy) return fail("aucun proxy (CapSolver exige le proxy du navigateur)");
    try {
      const captchaUrl = await this.findCaptchaUrl(page, text);
      if (!captchaUrl) return fail("URL du challenge DataDome introuvable");
      if (/[?&]t=bv(?:&|$)/.test(captchaUrl)) {
        return fail("adresse IP bloquée par DataDome (t=bv), changez de proxy");
      }
      const userAgent = this.userAgent ?? (await page.evaluate(() => navigator.userAgent));
      const content = await page.content().catch(() => "");
      const html = content.includes("captcha-delivery") ? content : undefined;
      const cookie = await solveDataDome({
        apiKey,
        captchaUrl,
        userAgent,
        proxy: capSolverProxy(proxy),
        html,
      });
      const { name, value } = parseDataDomeCookie(cookie);
      if (!this.context) throw new Error("Navigateur fermé pendant la résolution du CAPTCHA.");
      await this.context.addCookies([{ name, value, url: HOME }]);
      this.blocked = false;
      this.loadedAt = 0;
      this.headers = undefined;
      this.seenCaptchaUrl = undefined;
    } catch (error) {
      if (error instanceof CaptchaRequired) throw error;
      return fail(`échec de CapSolver : ${error instanceof Error ? error.message : String(error)}`);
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
    // Après un CAPTCHA, on ne recharge pas : la personne est peut-être en train de le résoudre.
    const fresh = this.blocked || Date.now() - this.loadedAt < PAGE_LIFETIME_MS;
    if (this.page && !this.page.isClosed() && this.headers && fresh) return this.page;
    await this.idle();

    if (!this.page || this.page.isClosed()) {
      this.page = await this.context!.newPage();
      this.userAgent = await spoofWindowsIdentity(this.context!, this.page);
      this.page.on("request", (request) => {
        const url = request.url();
        if (url.includes("captcha-delivery")) this.seenCaptchaUrl = url;
        const sent = request.headers();
        if (url.includes("/bff/api/") && sent["x-bff-key"]) {
          this.headers = Object.fromEntries(HEADERS.flatMap((name) => (sent[name] ? [[name, sent[name]]] : [])));
        }
      });
    }
    const page = this.page;
    // CAPTCHA affiché dès l'accueil et pas encore résolu : on laisse la page en place.
    if (this.blocked && page.frames().some((frame) => frame.url().includes("captcha-delivery"))) {
      throw new CaptchaRequired();
    }
    for (let solved = 0; ; solved++) {
      this.headers = undefined;
      this.seenCaptchaUrl = undefined;
      const ready = page
        .waitForRequest((request) => request.url().includes("/bff/api/") && "x-bff-key" in request.headers(), {
          timeout: 15_000,
        })
        .then(() => true, () => false);
      const response = await page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 20_000 });
      if (!(await ready) || !this.headers) {
        if (response?.status() === 403) {
          this.blocked = true;
          this.headers = undefined;
          if (solved >= 2) throw new Error("SNCF Connect demande encore un CAPTCHA après résolution.");
          await this.solveCaptcha(page);
          continue;
        }
        throw new Error(`SNCF Connect n'a pas chargé son application (statut ${response?.status() ?? "inconnu"}).`);
      }
      // La bannière de cookies reste sans réponse : rien n'est accepté, et elle ne gêne pas les appels.
      // Ne pas attendre son bouton : absent aux visites suivantes, cette attente figeait la page.
      this.loadedAt = Date.now();
      this.blocked = false;
      return page;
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
      undefined,
      false, // monde principal : la requête passe par le `fetch` de la page.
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
      if (status === 403 && text.includes("captcha-delivery")) {
        if (this.loadedAt !== loadedAt) {
          // Une autre requête a déjà résolu le CAPTCHA et rechargé la page.
          if (retries++ < 3) continue;
          throw new Error("SNCF Connect demande encore un CAPTCHA.");
        }
        this.blocked = true;
        this.headers = undefined;
        if (captchas++ >= 2) throw new Error("SNCF Connect demande encore un CAPTCHA après résolution.");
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
