/**
 * Un seul Chromium (Patchright) gardé « chaud » sur sncf-connect.com.
 *
 * Les appels à l'API interne du site partent de la page elle-même : ils portent
 * ses cookies, sa clé publique `x-bff-key` (relevée au chargement, jamais écrite
 * dans le code) et passent par la protection DataDome comme ceux du site. Un
 * CAPTCHA n'est pas contourné : la page reste ouverte pour une résolution à la
 * main via noVNC.
 */

import { chromium, type BrowserContext, type Page } from "patchright";

const HOME = "https://www.sncf-connect.com/";
const PAGE_LIFETIME_MS = 15 * 60_000;
/** Requêtes simultanées : au-delà, le risque de CAPTCHA augmente pour un gain faible. */
export const MAX_PARALLEL = 3;
const HEADERS = ["x-bff-key", "x-client-channel", "x-client-app-id", "x-api-env", "x-market-locale"];

export type Proxy = { server: string; username: string; password: string };

export class CaptchaRequired extends Error {
  constructor() {
    super("SNCF Connect demande une vérification (CAPTCHA DataDome).");
  }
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
  private readonly running = new Set<Promise<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();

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
      headless: false,
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      viewport: { width: 1366, height: 800 },
      args: ["--disable-dev-shm-usage"],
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

  private async load(proxy?: Proxy): Promise<Page> {
    if (!this.context || this.broken || JSON.stringify(proxy) !== JSON.stringify(this.proxy)) await this.launch(proxy);
    // Après un CAPTCHA, on ne recharge pas : la personne est peut-être en train de le résoudre.
    const fresh = this.blocked || Date.now() - this.loadedAt < PAGE_LIFETIME_MS;
    if (this.page && !this.page.isClosed() && this.headers && fresh) return this.page;
    await this.idle();

    if (!this.page || this.page.isClosed()) {
      this.page = await this.context!.newPage();
      this.page.on("request", (request) => {
        const sent = request.headers();
        if (request.url().includes("/bff/api/") && sent["x-bff-key"]) {
          this.headers = Object.fromEntries(HEADERS.flatMap((name) => (sent[name] ? [[name, sent[name]]] : [])));
        }
      });
    }
    // CAPTCHA affiché dès l'accueil et pas encore résolu : on laisse la page en place.
    if (this.blocked && this.page.frames().some((frame) => frame.url().includes("captcha-delivery"))) {
      throw new CaptchaRequired();
    }
    this.headers = undefined;
    const ready = this.page
      .waitForRequest((request) => request.url().includes("/bff/api/") && "x-bff-key" in request.headers(), {
        timeout: 15_000,
      })
      .then(() => true, () => false);
    const response = await this.page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 20_000 });
    if (!(await ready) || !this.headers) {
      if (response?.status() === 403) {
        this.blocked = true;
        await this.page.bringToFront();
        throw new CaptchaRequired();
      }
      throw new Error(`SNCF Connect n'a pas chargé son application (statut ${response?.status() ?? "inconnu"}).`);
    }
    // La bannière de cookies reste sans réponse : rien n'est accepté, et elle ne gêne pas les appels.
    // Ne pas attendre son bouton : absent aux visites suivantes, cette attente figeait la page.
    this.loadedAt = Date.now();
    return this.page;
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
    for (let attempt = 0; ; attempt++) {
      const { page, response, loadedAt } = await this.start(path, body, proxy);
      const { status, text } = await response;
      if (status === 200) {
        this.blocked = false;
        return JSON.parse(text);
      }
      if (status === 403 && text.includes("captcha-delivery")) {
        this.blocked = true;
        await page.bringToFront();
        throw new CaptchaRequired();
      }
      // Session expirée ou clé renouvelée : un rechargement, une fois, même pour plusieurs requêtes.
      if ((status === 401 || status === 403) && attempt === 0) {
        if (this.loadedAt === loadedAt) this.loadedAt = 0;
        this.blocked = false;
        continue;
      }
      throw new Error(`SNCF Connect a répondu ${status} : ${text.slice(0, 200)}`);
    }
  }
}
