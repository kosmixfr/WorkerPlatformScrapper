/**
 * Résolution des challenges DataDome par l'API CapSolver (`DatadomeSliderTask`).
 *
 * La clé est lue à l'exécution dans `CAPSOLVER_API_KEY` (ou un alias courant).
 * La tâche exige le même proxy et le même user-agent que le navigateur qui
 * envoie ensuite le cookie `datadome`.
 */

const API = "https://api.capsolver.com";
const REQUEST_TIMEOUT_MS = 15_000;
const SOLVE_TIMEOUT_MS = 45_000;

export type SolverProxy = { server: string; username: string; password: string };

type CapSolverResponse = {
  errorId?: number;
  errorCode?: string | null;
  errorDescription?: string | null;
  taskId?: string;
  status?: string;
  solution?: { cookie?: string; cookies?: string | Array<{ name?: string; value?: string }> };
};

export type DataDomeTask = {
  apiKey: string;
  captchaUrl: string;
  websiteURL?: string;
  userAgent: string;
  proxy: string;
  html?: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Clé API CapSolver fournie par les variables d'environnement du conteneur. */
export function capSolverApiKey(): string | undefined {
  for (const name of ["CAPSOLVER_API_KEY", "CAPSOLVER_KEY", "CAPSOLVER_CLIENT_KEY", "CAPSOLVER_APIKEY"]) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const unquoted = raw.replace(/^(['"])(.*)\1$/, "$2").trim();
    if (unquoted) return unquoted;
  }
  return undefined;
}

/** Convertit le proxy du navigateur au format attendu par CapSolver : `http:hôte:port:login:pass`. */
export function capSolverProxy(proxy: SolverProxy): string {
  const url = new URL(proxy.server.includes("://") ? proxy.server : `http://${proxy.server}`);
  const protocol = url.protocol.replace(":", "") || "http";
  const port = url.port || (protocol === "https" ? "443" : "80");
  const username = url.username ? decodeURIComponent(url.username) : proxy.username;
  const password = url.password ? decodeURIComponent(url.password) : proxy.password;
  const auth = username || password ? `:${username}:${password}` : "";
  return `${protocol}:${url.hostname}:${port}${auth}`;
}

async function call<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`CapSolver a répondu ${response.status} : ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Réponse CapSolver illisible : ${text.slice(0, 200)}`);
  }
}

function failure(response: CapSolverResponse, context: string): Error {
  const detail = response.errorDescription ?? response.errorCode ?? "raison inconnue";
  return new Error(`CapSolver (${context}) : ${detail}`);
}

function cookieValue(response: CapSolverResponse): string | undefined {
  const solution = response.solution;
  if (!solution) return undefined;
  if (solution.cookie) return solution.cookie;
  if (typeof solution.cookies === "string") return solution.cookies;
  if (Array.isArray(solution.cookies)) {
    const item = solution.cookies[0];
    if (item?.name && item.value !== undefined) return `${item.name}=${item.value}`;
  }
  return undefined;
}

export async function solveDataDome(task: DataDomeTask): Promise<string> {
  const { apiKey, ...fields } = task;
  const created = await call<CapSolverResponse>("/createTask", {
    clientKey: apiKey,
    task: {
      type: "DatadomeSliderTask",
      captchaUrl: fields.captchaUrl,
      userAgent: fields.userAgent,
      proxy: fields.proxy,
      ...(fields.websiteURL ? { websiteURL: fields.websiteURL } : {}),
      ...(fields.html ? { html: fields.html } : {}),
    },
  });
  if (created.errorId || !created.taskId) throw failure(created, "createTask");
  const taskId = created.taskId;

  const deadline = Date.now() + SOLVE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(1_500);
    const result = await call<CapSolverResponse>("/getTaskResult", { clientKey: apiKey, taskId });
    if (result.errorId) throw failure(result, "getTaskResult");
    if (result.status === "ready") {
      const cookie = cookieValue(result);
      if (!cookie) throw new Error("CapSolver n'a pas renvoyé de cookie DataDome.");
      return cookie;
    }
    if (result.status === "failed") throw failure(result, "getTaskResult");
  }
  throw new Error("CapSolver n'a pas résolu le challenge DataDome à temps.");
}

/**
 * Extrait `nom=valeur` d'un cookie renvoyé par CapSolver. Selon les tâches, la
 * solution contient `datadome=valeur; Max-Age=...` ou directement
 * `valeur; Max-Age=...` : dans ce dernier cas, les attributs ne font pas partie
 * de la valeur.
 */
export function parseDataDomeCookie(raw: string): { name: string; value: string } {
  const first = raw.split(";")[0].trim();
  const equals = first.indexOf("=");
  if (equals > 0) return { name: first.slice(0, equals).trim(), value: first.slice(equals + 1).trim() };
  return { name: "datadome", value: first };
}
