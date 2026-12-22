"""Fonctions « ENT » : sessions, agenda, dossiers de synthèse, notifications, pages."""

from __future__ import annotations

import json
import logging
import time
from datetime import date, timedelta
from typing import Any
from urllib.parse import quote

from . import ent_schemas as schemas
from .cesi_scraper import CesiError, Credentials, ProxyInfo, normalize_session, sanitize_kv_part
from .ent_parsing import (
    ENT_BASE,
    date_windows,
    extract_notifications,
    extract_page,
    extract_session_pages,
    merge_sessions,
    normalize_event,
    parse_transcript_url,
    pdf_text,
    resolve_page_url,
)
from .functions import CesiFunctions, _credentials, _elapsed_ms, _now_iso, _proxy, _push_dataset
from .platform_worker import PlatformContext, WarmWorker, WorkerError

LOGGER = logging.getLogger("cesi-worker")

DEFAULT_SCHEDULE_DAYS = 14
MAX_SCHEDULE_DAYS = 366


class EntFunctions:
    def __init__(self, files: CesiFunctions) -> None:
        self.files = files
        self.scraper = files.scraper

    async def _login(
        self, payload: dict[str, Any], context: PlatformContext
    ) -> tuple[Credentials, ProxyInfo, dict[str, str]]:
        credentials = _credentials(payload)
        proxy = await _proxy(context, payload)
        cookies = await self.scraper.ensure_login(credentials, proxy)
        return credentials, proxy, cookies

    async def _json(self, path: str, cookies: dict[str, str], proxy: ProxyInfo) -> Any:
        body = await self.scraper.fetch_html(ENT_BASE + path, cookies, proxy)
        try:
            return json.loads(body)
        except ValueError as exc:
            raise CesiError(f"Réponse JSON attendue de {path.split('?')[0]}") from exc

    async def _person_id(self, cookies: dict[str, str], proxy: ProxyInfo) -> str:
        """Identifiant ENT du compte connecté (jamais fourni par l'appelant)."""
        data = await self._json("/api/personne/favoris", cookies, proxy)
        person = str(data.get("codePersonne") or "") if isinstance(data, dict) else ""
        if not person.isdigit():
            raise CesiError("Identifiant de la personne connectée introuvable.")
        return person

    async def _semesters(self, cookies: dict[str, str], proxy: ProxyInfo) -> list[dict[str, Any]]:
        person = await self._person_id(cookies, proxy)
        data = await self._json(f"/api/semestre/all?codePersonne={person}", cookies, proxy)
        if not isinstance(data, list):
            raise CesiError("Liste des semestres illisible.")
        return data

    async def _sessions(self, cookies: dict[str, str], proxy: ProxyInfo) -> list[dict[str, Any]]:
        html = await self.scraper.fetch_html(f"{ENT_BASE}/rechercher-une-formation", cookies, proxy)
        try:
            semesters = await self._semesters(cookies, proxy)
        except CesiError as exc:
            LOGGER.warning("Semestres indisponibles : %s", exc)
            semesters = []
        return merge_sessions(html, semesters)

    async def _store(self, context: PlatformContext, payload: dict[str, Any], key: str, value: Any) -> None:
        if not bool(payload.get("storeInKv", True)):
            return
        try:
            await context.kv.set_value(key, value)
            await context.kv.flush()
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("%s non stocké en KV : %s", key, exc)

    # ------------------------------------------------------------- sessions

    async def list_sessions(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        started = time.perf_counter()
        _, proxy, cookies = await self._login(payload, context)
        sessions = await self._sessions(cookies, proxy)
        slugs = [session["slug"] for session in sessions if session["slug"]]

        await self._store(context, payload, "sessions:list", {"sessions": sessions, "updatedAt": _now_iso()})
        for session in sessions:
            await _push_dataset(context, "cesi-sessions", {**session, "at": _now_iso()})

        return {
            "count": len(sessions),
            "slugs": slugs,
            "sessions": sessions,
            "proxyUsed": bool(proxy.url),
            "durationMs": _elapsed_ms(started),
        }

    async def get_session(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        started = time.perf_counter()
        slug = normalize_session(payload["session"])
        _, proxy, cookies = await self._login(payload, context)
        url = f"{ENT_BASE}/{quote(slug, safe='')}"
        pages = extract_session_pages(await self.scraper.fetch_html(url, cookies, proxy), slug)
        if not pages:
            raise WorkerError(f"Aucune rubrique pour la session {slug!r} : vérifiez le slug avec list_sessions.")
        return {
            "session": slug,
            "url": url,
            "pages": pages,
            "proxyUsed": bool(proxy.url),
            "durationMs": _elapsed_ms(started),
        }

    # --------------------------------------------------------------- agenda

    async def get_schedule(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            start = date.fromisoformat(payload.get("startDate") or date.today().isoformat())
            end = (
                date.fromisoformat(payload["endDate"])
                if payload.get("endDate")
                else start + timedelta(days=DEFAULT_SCHEDULE_DAYS - 1)
            )
        except ValueError as exc:
            raise WorkerError(f"Date invalide (format AAAA-MM-JJ) : {exc}") from exc
        if end < start:
            raise WorkerError("endDate doit être postérieure ou égale à startDate.")
        if (end - start).days >= MAX_SCHEDULE_DAYS:
            raise WorkerError(f"Période limitée à {MAX_SCHEDULE_DAYS} jours.")

        _, proxy, cookies = await self._login(payload, context)
        person = await self._person_id(cookies, proxy)

        events: dict[tuple[str, str], dict[str, Any]] = {}
        for window_start, window_end in date_windows(start, end):
            data = await self._json(
                f"/api/seance/all?start={window_start}&end={window_end}&codePersonne={person}",
                cookies,
                proxy,
            )
            if not isinstance(data, list):
                raise CesiError("Agenda illisible.")
            for raw in data:
                event = normalize_event(raw)
                if start.isoformat() <= event["start"][:10] <= end.isoformat():
                    events[(event["id"], event["start"])] = event

        result = {
            "startDate": start.isoformat(),
            "endDate": end.isoformat(),
            "count": len(events),
            "events": sorted(events.values(), key=lambda event: (event["start"], event["title"])),
        }
        await self._store(context, payload, "schedule:last", {**result, "updatedAt": _now_iso()})
        return {**result, "proxyUsed": bool(proxy.url), "durationMs": _elapsed_ms(started)}

    # ------------------------------------------------- dossiers de synthèse

    async def download_transcript(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        semester = str(payload["semester"])
        wanted_session = str(payload.get("sessionId") or "")
        _, proxy, cookies = await self._login(payload, context)

        matches = [
            (entry, item)
            for entry in await self._semesters(cookies, proxy)
            if not wanted_session or str(entry.get("codeSession")) == wanted_session
            for item in entry.get("semestres") or []
            if str(item.get("numeroSemestre")) == semester and item.get("urlDossier")
        ]
        if not matches:
            raise WorkerError(f"Aucun dossier pour le semestre {semester} : voir list_sessions.")
        if len(matches) > 1:
            choices = ", ".join(f"{entry.get('codeSession')} ({entry.get('libelleSession')})" for entry, _ in matches)
            raise WorkerError(f"Semestre {semester} présent dans plusieurs sessions, précisez sessionId : {choices}")

        entry, item = matches[0]
        label = str(entry.get("libelleSession") or "")
        forwarded = {
            key: payload[key]
            for key in ("entUsername", "entPassword", "useHostProxy", "storeInKv", "kvStore", "publicUrlExpiresIn")
            if key in payload
        }
        result = await self.files.download_file(
            {
                **forwarded,
                "fileUrl": item["urlDossier"],
                "filename": f"dossier-synthese-{sanitize_kv_part(label)}-S{semester}.pdf",
            },
            context,
        )
        if result["mimeType"] != "application/pdf":
            raise CesiError(f"Le dossier n'est pas un PDF (type reçu : {result['mimeType']}).")
        return {**result, "sessionId": str(entry.get("codeSession")), "session": label, "semester": semester}

    # -------------------------------------------------------- notifications

    async def list_notifications(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        started = time.perf_counter()
        _, proxy, cookies = await self._login(payload, context)
        html = await self.scraper.fetch_html(f"{ENT_BASE}/api/notifications/popup", cookies, proxy)
        notifications = extract_notifications(html)
        await self._store(
            context, payload, "notifications:list", {"notifications": notifications, "updatedAt": _now_iso()}
        )
        return {
            "count": len(notifications),
            "notifications": notifications,
            "proxyUsed": bool(proxy.url),
            "durationMs": _elapsed_ms(started),
        }

    # ---------------------------------------------------------------- page

    async def read_page(self, payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        started = time.perf_counter()
        transcript = parse_transcript_url(payload["url"])
        if transcript is not None:
            return await self._read_transcript(transcript, payload, context, started)
        url = resolve_page_url(payload["url"])
        _, proxy, cookies = await self._login(payload, context)
        page = extract_page(await self.scraper.fetch_html(url, cookies, proxy), url)
        return {"url": url, **page, "proxyUsed": bool(proxy.url), "durationMs": _elapsed_ms(started)}

    async def _read_transcript(
        self,
        query: dict[str, str],
        payload: dict[str, Any],
        context: PlatformContext,
        started: float,
    ) -> dict[str, Any]:
        """Texte d'un dossier de synthèse. L'URL demandée sert seulement à choisir
        le semestre : on télécharge celle que l'ENT fournit pour le compte connecté."""
        _, proxy, cookies = await self._login(payload, context)
        if query.get("codePersonne") != await self._person_id(cookies, proxy):
            raise CesiError("Seuls les dossiers du compte connecté sont lisibles.")
        for entry in await self._semesters(cookies, proxy):
            if str(entry.get("codeSession")) != query.get("codeSession"):
                continue
            for item in entry.get("semestres") or []:
                semester = str(item.get("numeroSemestre"))
                if semester != query.get("numeroSemestre") or not item.get("urlDossier"):
                    continue
                document = await self.scraper.download_file(item["urlDossier"], cookies, proxy)
                if document.mime_type != "application/pdf":
                    raise CesiError(f"Le dossier n'est pas un PDF (type reçu : {document.mime_type}).")
                return {
                    "url": item["urlDossier"],
                    "title": f"Dossier de synthèse - {entry.get('libelleSession')} - S{semester}",
                    "text": pdf_text(document.data),
                    "links": [],
                    "files": [],
                    "proxyUsed": bool(proxy.url),
                    "durationMs": _elapsed_ms(started),
                }
        raise WorkerError("Dossier introuvable : voir list_sessions.")


def register_ent_functions(worker: WarmWorker, files: CesiFunctions) -> None:
    functions = EntFunctions(files)
    definitions = (
        (
            "list_sessions",
            "Liste les sessions CESI du compte : slugs (à passer en `session` aux autres fonctions), "
            "libellés, codes promo, identifiants et semestres.",
            schemas.LIST_SESSIONS_INPUT,
            schemas.LIST_SESSIONS_OUTPUT,
            functions.list_sessions,
        ),
        (
            "get_session",
            "Liste les rubriques d'une session (documents partagés, programme, calendrier, informations…).",
            schemas.GET_SESSION_INPUT,
            schemas.GET_SESSION_OUTPUT,
            functions.get_session,
        ),
        (
            "get_schedule",
            "Retourne l'emploi du temps du compte entre deux dates : séances, horaires, salles, intervenants.",
            schemas.GET_SCHEDULE_INPUT,
            schemas.GET_SCHEDULE_OUTPUT,
            functions.get_schedule,
        ),
        (
            "download_transcript",
            "Télécharge le dossier de synthèse (relevé de notes PDF) d'un semestre du compte connecté.",
            schemas.DOWNLOAD_TRANSCRIPT_INPUT,
            schemas.DOWNLOAD_TRANSCRIPT_OUTPUT,
            functions.download_transcript,
        ),
        (
            "list_notifications",
            "Liste les notifications récentes du compte (nouveaux documents, informations…).",
            schemas.LIST_NOTIFICATIONS_INPUT,
            schemas.LIST_NOTIFICATIONS_OUTPUT,
            functions.list_notifications,
        ),
        (
            "read_page",
            "Lit une page de ent.cesi.fr : texte principal, liens et fichiers joints. Accepte aussi "
            "l'URL d'un dossier de synthèse (/api/semestre/dossier?...) et en retourne le texte.",
            schemas.READ_PAGE_INPUT,
            schemas.READ_PAGE_OUTPUT,
            functions.read_page,
        ),
    )
    for name, description, input_schema, output_schema, handler in definitions:
        worker.expose(
            name=name,
            description=description,
            input_schema=input_schema,
            output_schema=output_schema,
            handler=handler,
        )
