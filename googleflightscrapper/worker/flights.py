"""Recherche Google Flights : Patchright (Playwright furtif) pilote Chromium.

Le navigateur est lancé via Patchright, une version furtive de Playwright.
Si `CAPSOLVER_API_KEY` est défini dans l'environnement, l'extension officielle
CapSolver est chargée dans un contexte persistant : elle résout automatiquement
les CAPTCHA Google. Sans clé (ou si la résolution échoue), la page reste ouverte
pour qu'une personne la résolve via noVNC ; les cookies du profil persistant
servent ensuite aux recherches suivantes.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlsplit

from patchright.async_api import BrowserContext, Locator, Page, Playwright, async_playwright
from patchright.async_api import Error as PlaywrightError
from patchright.async_api import TimeoutError as PlaywrightTimeout
from scrapling.parser import Selector

from .url import search_url

LOGGER = logging.getLogger("google-flights")

RESULTS = '[aria-label*="Select flight"]'
# « Cheapest from €303 ». Pendant le chargement : « from Fetching results », sans
# prix ; ce texte reste ensuite (masqué à l'écran) devant le prix.
CHEAPEST_PRICE = re.compile(r"from\s*(Fetching results\s*)?\D{0,5}\d")
MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]
TRIP = re.compile(
    r"flight with (?P<airlines>.+?)\. (?:.*?)"
    r"Leaves (?P<from>.+?) at (?P<dep_time>\d+:\d+ [AP]M) on \w+, (?P<dep_month>\w+) (?P<dep_day>\d+) "
    r"and arrives at (?P<to>.+?) at (?P<arr_time>\d+:\d+ [AP]M) on \w+, (?P<arr_month>\w+) (?P<arr_day>\d+)\."
)

DEFAULT_EXTENSION_PATH = "/opt/capsolver-extension"
DEFAULT_PROFILE_DIR = "/tmp/google-flights-profile"
# Taille de la page, et donc de la vidéo enregistrée.
VIEWPORT = {"width": 1366, "height": 800}


class CaptchaRequired(RuntimeError):
    """Google demande une vérification humaine."""


def _local_datetime(time: str, month_name: str, day: str, search_date: str) -> str:
    """« 11:20 AM » + « February 10 » → « 2027-02-10T11:20 » (heure de l'aéroport)."""
    clock, half = time.split(" ")
    hour, minute = clock.split(":")
    month = MONTHS.index(month_name) + 1
    # Un vol parti fin décembre peut arriver en janvier de l'année suivante.
    year = int(search_date[:4]) + (1 if month < int(search_date[5:7]) else 0)
    hours = int(hour) % 12 + (12 if half == "PM" else 0)
    return f"{year}-{month:02d}-{int(day):02d}T{hours:02d}:{minute}"


def parse_flight(label: str, search_date: str) -> dict[str, Any] | None:
    """Analyse le libellé d'accessibilité (en anglais) d'une ligne de résultat."""
    # Google utilise des espaces insécables, notamment avant AM/PM.
    text = " ".join(label.split())
    trip = TRIP.search(text)
    if not trip:
        return None
    price = re.match(r"From ([\d,]+) ", text)
    stops = re.search(r"(\d+) stops? flight", text)
    duration = re.search(r"Total duration (?:(\d+) hr)? ?(?:(\d+) min)?", text)
    hours, minutes = (int(part or 0) for part in duration.groups()) if duration else (0, 0)
    return {
        "price": int(price[1].replace(",", "")) if price else None,
        "airlines": trip["airlines"],
        "stops": int(stops[1]) if stops else 0,
        "departureAirport": trip["from"],
        "departure": _local_datetime(trip["dep_time"], trip["dep_month"], trip["dep_day"], search_date),
        "arrivalAirport": trip["to"],
        "arrival": _local_datetime(trip["arr_time"], trip["arr_month"], trip["arr_day"], search_date),
        "durationMinutes": hours * 60 + minutes,
        "description": text.removesuffix("Select flight").strip(),
    }


def parse_cheapest_tab(text: str) -> int | None:
    """Onglet « Cheapest from €303 » : le minimum, même si le vol est masqué dans la liste."""
    match = re.search(r"from\D*?(\d[\d,]*)", " ".join(text.split()))
    return int(match[1].replace(",", "")) if match else None


def parse_calendar(body: str) -> dict[tuple[str, str | None], int | None] | None:
    """Réponse de `GetCalendarPicker` : {(aller, retour): prix} ; None si Google refuse."""
    entries: dict[tuple[str, str | None], int | None] = {}
    for line in body.splitlines():
        if not line.startswith('[["wrb.fr"'):
            continue
        payload = json.loads(line)[0][2]
        if payload is None:  # ErrorResponse à la place des données
            return None
        for depart, back, offer, *_ in json.loads(payload)[1]:
            entries[(depart, back)] = offer[0][1] if offer and offer[0] else None
    return entries or None


def parse_results(html: str, search_date: str) -> list[dict[str, Any]]:
    labels = [element.attrib["aria-label"] for element in Selector(html).css(RESULTS)]
    flights = [flight for label in labels if (flight := parse_flight(label, search_date))]
    if labels and not flights:
        raise RuntimeError(f"Format des résultats non reconnu : {labels[0][:200]}")
    return flights


class FlightBrowser:
    """Un seul Chromium furtif (Patchright), affiché sur l'écran virtuel.

    Le contexte est persistant (requis pour charger une extension Chrome) et
    conserve les cookies entre les recherches et les redémarrages.
    """

    def __init__(self) -> None:
        self._playwright: Playwright | None = None
        self._context: BrowserContext | None = None
        self._proxy: dict[str, str] | None = None
        self._captcha_page: Page | None = None
        self._solver_enabled = False
        self._lock = asyncio.Lock()

    @staticmethod
    def _capsolver_settings() -> tuple[str | None, Path | None]:
        """Lit la clé et le dossier d'extension depuis l'environnement."""
        api_key = (os.getenv("CAPSOLVER_API_KEY") or "").strip() or None
        extension = Path(os.getenv("CAPSOLVER_EXTENSION_PATH", DEFAULT_EXTENSION_PATH)).expanduser()
        if not api_key:
            LOGGER.warning(
                "CAPSOLVER_API_KEY absent : extension CapSolver désactivée, les CAPTCHA resteront à résoudre à la main."
            )
            return None, None
        if not extension.is_dir():
            LOGGER.warning(
                "Extension CapSolver introuvable dans %s : CAPTCHA à résoudre à la main.", extension
            )
            return None, None
        return api_key, extension

    @staticmethod
    async def _inject_capsolver_key(context: BrowserContext, api_key: str) -> None:
        """Écrit la clé dans le stockage de l'extension, sans jamais la journaliser."""
        worker = (
            context.service_workers[0]
            if context.service_workers
            else await context.wait_for_event("serviceworker", timeout=15_000)
        )
        await worker.evaluate(
            """async (key) => {
                const stored = await chrome.storage.local.get("config");
                const config = (stored && stored.config) || {};
                config.apiKey = key;
                await chrome.storage.local.set({ config });
                // Force la relecture de assets/config.js avec la clé à jour.
                await chrome.storage.local.remove("defaultConfig");
            }""",
            api_key,
        )

    async def _launch_context(self, proxy: dict[str, str] | None) -> BrowserContext:
        assert self._playwright is not None
        profile = Path(os.getenv("GOOGLE_FLIGHTS_PROFILE_DIR", DEFAULT_PROFILE_DIR)).expanduser()
        profile.mkdir(parents=True, exist_ok=True)

        api_key, extension = self._capsolver_settings()
        # Sans ces options, Chromium ralentit les onglets en arrière-plan : or le
        # calendrier des tarifs en charge plusieurs à la fois.
        args = [
            "--disable-dev-shm-usage",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
        ]
        if extension is not None:
            args.extend([
                f"--disable-extensions-except={extension}",
                f"--load-extension={extension}",
            ])

        LOGGER.info("Lancement de Chromium Patchright (headless=False, DISPLAY=%s)", os.getenv("DISPLAY", "(défaut)"))
        context = await self._playwright.chromium.launch_persistent_context(
            str(profile),
            headless=False,
            args=args,
            locale="en-US",
            viewport=VIEWPORT,
            **({"proxy": proxy} if proxy else {}),
        )
        self._solver_enabled = False
        if api_key is not None and extension is not None:
            try:
                await self._inject_capsolver_key(context, api_key)
                self._solver_enabled = True
                LOGGER.info("Extension CapSolver chargée.")
            except PlaywrightError:
                LOGGER.warning("Impossible de configurer l'extension CapSolver.", exc_info=True)
        return context

    async def _get_context(self, proxy: dict[str, str] | None) -> BrowserContext:
        async with self._lock:
            if self._context is not None:
                browser = self._context.browser
                if browser is not None and not browser.is_connected():
                    self._context = None
            if self._context is None or proxy != self._proxy:
                if self._context is not None:
                    try:
                        await self._context.close()
                    except PlaywrightError:
                        LOGGER.warning("Fermeture du contexte précédent impossible.", exc_info=True)
                if self._playwright is None:
                    self._playwright = await async_playwright().start()
                self._proxy = proxy
                self._context = await self._launch_context(proxy)
            return self._context

    async def close(self) -> None:
        if self._context is not None:
            try:
                await self._context.close()
            except PlaywrightError:
                LOGGER.warning("Fermeture du contexte impossible.", exc_info=True)
            self._context = None
        if self._playwright is not None:
            await self._playwright.stop()
            self._playwright = None

    @asynccontextmanager
    async def _results_page(
        self,
        url: str,
        proxy: dict[str, str] | None,
        *,
        price_only: bool = False,
        video: Path | None = None,
    ) -> AsyncIterator[Page]:
        """Ouvre une recherche et rend la page une fois les résultats affichés.

        Avec `video`, la page est filmée dans ce fichier (WebM) jusqu'à sa fermeture.
        """
        context = await self._get_context(proxy)
        page = await context.new_page()
        keep_open = False
        recording = False
        try:
            if video is not None:
                try:
                    await page.screencast.start(path=video, size=VIEWPORT)
                    recording = True
                except PlaywrightError:
                    LOGGER.warning("Enregistrement vidéo impossible.", exc_info=True)
            await page.goto(url, wait_until="domcontentloaded", timeout=45_000)
            if urlsplit(page.url).hostname == "consent.google.com":
                # Refus des cookies non essentiels.
                await page.get_by_role("button", name="Reject all").first.click()
                await page.wait_for_url(re.compile(r"/travel/flights"), timeout=30_000)
            await self._pass_captcha(page)

            await self._wait_for_results(page, price_only)
            yield page
        except CaptchaRequired:
            # On garde la page : la personne la résout dans le navigateur en direct.
            if self._captcha_page is not None and not self._captcha_page.is_closed():
                await self._captcha_page.close()
            self._captcha_page = page
            keep_open = True
            await page.bring_to_front()
            raise
        finally:
            if recording:
                try:
                    await page.screencast.stop()
                except PlaywrightError:
                    LOGGER.warning("Fin d'enregistrement vidéo impossible.", exc_info=True)
            if not keep_open and not page.is_closed():
                await page.close()

    async def search(
        self,
        *,
        proxy: dict[str, str] | None = None,
        max_results: int = 10,
        video: bool = False,
        **params: Any,
    ) -> tuple[str, list[dict[str, Any]], bytes | None]:
        """URL consultée, vols trouvés et, avec `video`, l'enregistrement WebM."""
        url = search_url(**params)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "search.webm" if video else None
            async with self._results_page(url, proxy, video=path) as page:
                flights = parse_results(await page.content(), params["depart_date"])
            # Le fichier n'est complet qu'une fois l'enregistrement arrêté.
            recording = path.read_bytes() if path is not None and path.is_file() else None
        return url, flights[:max_results], recording

    async def cheapest_price(
        self, *, proxy: dict[str, str] | None = None, video: Path | None = None, **params: Any
    ) -> int | None:
        """Prix le plus bas d'une date ; None si Google ne propose aucun vol.

        Avec `video`, la recherche est filmée dans ce fichier (WebM).
        """
        async with self._results_page(search_url(**params), proxy, price_only=True, video=video) as page:
            flights = parse_results(await page.content(), params["depart_date"])
            prices = [flight["price"] for flight in flights if flight["price"] is not None]
            tab = page.get_by_role("tab", name=re.compile("Cheapest"))
            if await tab.count():
                cheapest = parse_cheapest_tab(await tab.first.inner_text())
                if cheapest is not None:
                    prices.append(cheapest)
        return min(prices, default=None)

    async def calendar_prices(
        self, *, proxy: dict[str, str] | None = None, video: bool = False, **params: Any
    ) -> tuple[dict[str, int | None], bytes | None]:
        """Prix par date de départ lus dans le sélecteur de dates, en une seule page.

        Google y donne deux mois à partir de `depart_date` ; avec `return_date`, la
        durée du séjour est la même pour chaque départ. Dictionnaire vide si Google
        refuse (un seul essai : recharger n'y change rien). Avec `video`,
        l'enregistrement WebM de la page.
        """
        depart, back = params["depart_date"], params.get("return_date")
        stay = date.fromisoformat(back) - date.fromisoformat(depart) if back else None
        prices: dict[str, int | None] = {}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "calendar.webm" if video else None
            async with self._results_page(search_url(**params), proxy, video=path) as page:
                entries = await self._open_date_picker(page)
                if entries is None:
                    LOGGER.warning("Prix du sélecteur de dates refusés par Google.")
                else:
                    prices = {
                        start: price
                        for (start, end), price in entries.items()
                        if (date.fromisoformat(end) - date.fromisoformat(start) if end else None) == stay
                    }
                    if path is not None:
                        # Le temps que les prix reçus s'affichent à l'image.
                        await page.wait_for_timeout(1_500)
            recording = path.read_bytes() if prices and path is not None and path.is_file() else None
        return prices, recording

    @staticmethod
    async def _open_date_picker(page: Page) -> dict[tuple[str, str | None], int | None] | None:
        """Ouvre le sélecteur de dates et lit les prix que la page reçoit."""
        try:
            async with page.expect_response(re.compile("GetCalendarPicker"), timeout=10_000) as info:
                await page.get_by_role("textbox", name="Departure").first.click()
            return parse_calendar(await (await info.value).text())
        except PlaywrightTimeout:
            return None

    async def _pass_captcha(self, page: Page) -> None:
        """Laisse CapSolver résoudre le CAPTCHA, ou exige une résolution manuelle."""
        if not urlsplit(page.url).path.startswith("/sorry"):
            return
        if not self._solver_enabled:
            raise CaptchaRequired("Google demande une vérification (CAPTCHA).")
        timeout_seconds = float(os.getenv("CAPSOLVER_TIMEOUT_SECONDS", "120"))
        LOGGER.info("CAPTCHA Google détecté : résolution par l'extension CapSolver…")
        try:
            await page.wait_for_url(
                lambda current: not urlsplit(current).path.startswith("/sorry"),
                timeout=timeout_seconds * 1000,
                wait_until="domcontentloaded",
            )
        except PlaywrightTimeout as exc:
            raise CaptchaRequired(
                f"Google demande une vérification (CAPTCHA) et CapSolver n'a pas abouti en {int(timeout_seconds)} s."
            ) from exc
        LOGGER.info("CAPTCHA résolu par CapSolver.")

    async def _wait_for_results(self, page: Page, price_only: bool) -> None:
        results = page.locator(RESULTS).first
        # Seuls les messages réellement affichés comptent : la page en garde de masqués.
        empty = page.get_by_text(re.compile(r"^\s*No (\w+ )?flights found\s*$", re.I)).filter(visible=True)
        failure = page.get_by_text("Oops, something went wrong").filter(visible=True)
        for attempt in range(2):
            try:
                await results.or_(empty.first).or_(failure.first).first.wait_for(state="attached", timeout=30_000)
            except PlaywrightTimeout:
                await self._pass_captcha(page)
                raise RuntimeError(
                    "Google Flights n'a affiché aucun résultat. Vérifiez les codes aéroport et les dates."
                ) from None
            if price_only:
                await self._wait_for_cheapest(page, failure)
            else:
                # Les lignes arrivent par vagues, et l'erreur de Google parfois après coup.
                await page.wait_for_timeout(1_500)
            if await failure.count() == 0:
                return
            if attempt == 0:
                await page.reload(wait_until="domcontentloaded")
                await self._pass_captcha(page)
        raise RuntimeError("Google Flights renvoie une erreur (« Oops, something went wrong »). Réessayez plus tard.")

    @staticmethod
    async def _wait_for_cheapest(page: Page, failure: Locator) -> None:
        """Attend le prix de l'onglet « Cheapest », chargé après la liste.

        Inutile d'attendre le reste de la page : c'est le minimum de la recherche.
        """
        tab = page.get_by_role("tab").filter(has_text="Cheapest")
        if await tab.count():
            priced = tab.filter(has_text=CHEAPEST_PRICE)
            try:
                await priced.or_(failure).first.wait_for(state="attached", timeout=10_000)
                return
            except PlaywrightTimeout:
                LOGGER.warning("Prix de l'onglet Cheapest non affiché : minimum pris dans la liste.")
        else:
            await page.wait_for_timeout(1_500)
