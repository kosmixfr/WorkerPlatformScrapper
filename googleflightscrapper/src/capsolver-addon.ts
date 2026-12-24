/**
 * Préparation de l'extension Firefox CapSolver (AMO) pour Camoucat.
 *
 * L'image Docker télécharge et extrait l'extension dans `addons/capsolver`.
 * Au lancement, une copie temporaire reçoit `capsolver-autoconfig.js` qui
 * enregistre la clé API (`CAPSOLVER_API_KEY`) dans le stockage local de
 * l'extension : aucune clé n'est écrite dans l'image ni dans les journaux.
 */

import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ADDON_DIR = fileURLToPath(new URL("../addons/capsolver", import.meta.url));
const AUTO_CONFIG_SCRIPT = "capsolver-autoconfig.js";

let prepared: Promise<string | undefined> | undefined;

/** Clé API CapSolver lue depuis l'environnement (plusieurs alias courants acceptés). */
export function capSolverApiKey(): string | undefined {
  for (const name of ["CAPSOLVER_API_KEY", "CAPSOLVER_KEY", "CAPSOLVER_CLIENT_KEY", "CAPSOLVER_APIKEY"]) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const unquoted = raw.replace(/^(['"])(.*)\1$/, "$2").trim();
    if (unquoted) return unquoted;
  }
  return undefined;
}

function sourceDir(): string | undefined {
  const configured = process.env.CAPSOLVER_ADDON_DIR?.trim();
  const candidates = configured ? [configured, DEFAULT_ADDON_DIR] : [DEFAULT_ADDON_DIR];
  for (const dir of candidates) {
    if (existsSync(join(dir, "manifest.json"))) return dir;
  }
  return undefined;
}

async function prepare(): Promise<string | undefined> {
  const source = sourceDir();
  if (!source) {
    console.warn(
      `[google-flights] extension CapSolver introuvable (${process.env.CAPSOLVER_ADDON_DIR ?? DEFAULT_ADDON_DIR}) : lancement sans extension.`,
    );
    return undefined;
  }
  const apiKey = capSolverApiKey();
  if (!apiKey) {
    console.warn(
      "[google-flights] CAPSOLVER_API_KEY absent : extension CapSolver non configurée, CAPTCHA à résoudre à la main via noVNC.",
    );
    return source;
  }
  try {
    const destination = join(tmpdir(), `gflights-capsolver-addon-${process.pid}`);
    rmSync(destination, { recursive: true, force: true });
    cpSync(source, destination, { recursive: true });

    const manifestPath = join(destination, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const scripts: string[] = Array.isArray(manifest.background?.scripts) ? manifest.background.scripts : [];
    if (!scripts.includes(AUTO_CONFIG_SCRIPT)) scripts.push(AUTO_CONFIG_SCRIPT);
    manifest.background = { ...(manifest.background ?? {}), scripts };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const overrides = {
      apiKey,
      useCapsolver: true,
      manualSolving: false,
      enabledForRecaptcha: true,
      enabledForRecaptchaV3: true,
      enabledForTurnstile: true,
      reCaptchaMode: "click",
      reCaptchaRepeatTimes: 10,
      reCaptcha3TaskType: "ReCaptchaV3TaskProxyLess",
    };
    writeFileSync(
      join(destination, AUTO_CONFIG_SCRIPT),
      `(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api || !api.storage || !api.storage.local) return;
  const overrides = ${JSON.stringify(overrides)};
  api.storage.local
    .get("config")
    .then((stored) => {
      const current = stored && stored.config ? stored.config : {};
      return api.storage.local.set({ config: { ...current, ...overrides } });
    })
    .catch(() => {});
})();
`,
    );
    return destination;
  } catch (error) {
    console.warn(
      `[google-flights] préparation de l'extension CapSolver impossible, utilisation du dossier d'origine : ${
        error instanceof Error ? error.message : error
      }`,
    );
    return source;
  }
}

/** Chemin du dossier d'extension à passer à Camoucat (`addons`). */
export function prepareCapsolverAddon(): Promise<string | undefined> {
  prepared ??= prepare();
  return prepared;
}
