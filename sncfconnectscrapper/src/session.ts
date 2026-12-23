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
  private queue: Promise<unknown> = Promise.resolve();

  /** Les appels sont mis en file : une seule page, et un rythme doux pour le site. */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.context = undefined;
    this.page = undefined;
    this.headers = undefined;
  }

  private async launch(proxy?: Proxy): Promise<void> {
    await this.close();
    this.proxy = proxy;
    this.blocked = false;
    this.context = await chromium.launchPersistentContext(process.env.SNCF_PROFILE_DIR ?? "/tmp/sncf-profile", {
      headless: false,
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      viewport: { width: 1366, height: 800 },
      args: ["--disable-dev-shm-usage"],
      ...(proxy ? { proxy } : {}),
    });
    this.context.on("close", () => {
      this.context = undefined;
      this.page = undefined;
    });
  }

  private async open(proxy?: Proxy): Promise<Page> {
    if (!this.context || JSON.stringify(proxy) !== JSON.stringify(this.proxy)) await this.launch(proxy);
    // Après un CAPTCHA, on ne recharge pas : la personne est peut-être en train de le résoudre.
    const fresh = this.blocked || Date.now() - this.loadedAt < PAGE_LIFETIME_MS;
    if (this.page && !this.page.isClosed() && this.headers && fresh) return this.page;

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
        timeout: 30_000,
      })
      .then(() => true, () => false);
    const response = await this.page.goto(HOME, { waitUntil: "domcontentloaded", timeout: 45_000 });
    if (!(await ready) || !this.headers) {
      if (response?.status() === 403) {
        this.blocked = true;
        await this.page.bringToFront();
        throw new CaptchaRequired();
      }
      throw new Error(`SNCF Connect n'a pas chargé son application (statut ${response?.status() ?? "inconnu"}).`);
    }
    // Refus des cookies non essentiels ; la bannière n'apparaît qu'une fois par profil.
    await this.page
      .getByRole("button", { name: "Continuer sans accepter" })
      .click({ timeout: 3_000 })
      .catch(() => {});
    this.loadedAt = Date.now();
    return this.page;
  }

  /** POST JSON vers l'API interne ; renvoie la réponse décodée. */
  post(path: string, body: unknown, proxy?: Proxy): Promise<any> {
    return this.serialize(async () => {
      for (let attempt = 0; ; attempt++) {
        const page = await this.open(proxy);
        const { status, text } = await page.evaluate(
          async ({ path, headers, body }) => {
            const response = await fetch(path, {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json", ...headers },
              body,
              signal: AbortSignal.timeout(20_000),
            });
            return { status: response.status, text: await response.text() };
          },
          { path, headers: this.headers!, body: JSON.stringify(body) },
          undefined,
          false, // monde principal : la requête passe par le `fetch` de la page.
        );
        if (status === 200) {
          this.blocked = false;
          return JSON.parse(text);
        }
        if (status === 403 && text.includes("captcha-delivery")) {
          this.blocked = true;
          await page.bringToFront();
          throw new CaptchaRequired();
        }
        // Session expirée ou clé renouvelée : un rechargement, une fois.
        if ((status === 401 || status === 403) && attempt === 0) {
          this.loadedAt = 0;
          this.blocked = false;
          continue;
        }
        throw new Error(`SNCF Connect a répondu ${status} : ${text.slice(0, 200)}`);
      }
    });
  }
}
