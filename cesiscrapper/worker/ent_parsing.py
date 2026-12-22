"""Parsing des pages et API JSON de l'ENT hors documents partagés.

Sessions, menu d'une session, agenda, notifications et pages quelconques.
Fonctions pures (aucune requête réseau).
"""

from __future__ import annotations

from datetime import date, timedelta
from io import BytesIO
from typing import Any
from urllib.parse import parse_qs, urljoin, urlparse

from pypdf import PdfReader
from scrapling.parser import Adaptor

from .cesi_scraper import CesiError, documents_url, extract_document_files

ENT_BASE = "https://ent.cesi.fr"
ENT_HOST = "ent.cesi.fr"

# Chemins qui déclenchent des actions (déconnexion, servlets) ou ne sont pas des pages.
_FORBIDDEN_PREFIXES = ("/identification", "/servlet", "/api")


def _clean(value: Any) -> str:
    return " ".join(str(value or "").split())


def _text(element: Any, selector: str) -> str:
    found = element.css(selector)
    return _clean(found[0].get_all_text(separator=" ")) if found else ""


def _slug_from_url(url: str) -> str | None:
    parts = [part for part in urlparse(url or "").path.split("/") if part]
    return parts[0] if parts else None


# ------------------------------------------------------------------ sessions


def merge_sessions(search_html: str, semesters: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fusionne la page « rechercher-une-formation » et `/api/semestre/all`.

    La page donne slug + code promo, l'API donne l'identifiant numérique et les
    semestres, y compris pour les sessions qui n'ont pas de site (slug null).
    """
    sessions: list[dict[str, Any]] = []

    def new_session(label: str, url: str) -> dict[str, Any]:
        slug = _slug_from_url(url)
        session = {
            "slug": slug,
            "label": label,
            "code": None,
            "sessionId": None,
            "url": url or None,
            "documentsUrl": documents_url(slug) if slug else None,
            "active": None,
            "semesters": [],
        }
        sessions.append(session)
        return session

    for anchor in Adaptor(search_html).css(".choix_session__liste a"):
        href = _clean(anchor.attrib.get("href"))
        text = _clean(anchor.get_all_text(separator=" "))
        if not href or not text:
            continue
        label, separator, code = text.rpartition(" - ")
        session = new_session(label if separator else text, urljoin(ENT_BASE, href))
        session["code"] = code if separator else None

    by_slug = {session["slug"]: session for session in sessions}
    for entry in semesters:
        url = str(entry.get("url") or "")
        label = _clean(entry.get("libelleSession"))
        session = by_slug.get(_slug_from_url(url)) or new_session(label, url)
        session["sessionId"] = str(entry.get("codeSession") or "") or None
        session["active"] = bool(entry.get("active"))
        session["semesters"] = [
            str(item.get("numeroSemestre"))
            for item in entry.get("semestres") or []
            if item.get("numeroSemestre") is not None
        ]
    return sessions


def extract_session_pages(html: str, slug: str) -> list[dict[str, str]]:
    """Rubriques du menu d'une session (documents partagés, trombinoscope…)."""
    prefix = f"/{slug}/"
    pages: dict[str, dict[str, str]] = {}
    for anchor in Adaptor(html).css(".sidebar-navigation a"):
        url = urljoin(ENT_BASE, _clean(anchor.attrib.get("href")))
        path = urlparse(url).path
        title = _clean(anchor.get_all_text(separator=" "))
        if not path.startswith(prefix) or not title:
            continue
        pages.setdefault(url, {"title": title, "url": url})
    return list(pages.values())


# -------------------------------------------------------------------- agenda


def date_windows(start: date, end: date, size: int = 28) -> list[tuple[date, date]]:
    """Découpe [start, end] en fenêtres [début, fin exclue] acceptées par l'ENT."""
    windows: list[tuple[date, date]] = []
    stop = end + timedelta(days=1)
    current = start
    while current < stop:
        following = min(current + timedelta(days=size), stop)
        windows.append((current, following))
        current = following
    return windows


def normalize_event(raw: dict[str, Any]) -> dict[str, Any]:
    teachers = [
        _clean(f"{person.get('prenom') or ''} {person.get('nom') or ''}")
        for person in raw.get("intervenants") or []
    ]
    return {
        "id": str(raw.get("code") or ""),
        "title": _clean(raw.get("title")),
        "start": str(raw.get("start") or ""),
        "end": str(raw.get("end") or ""),
        "allDay": bool(raw.get("allDay")),
        "module": _clean(raw.get("nomModule")),
        "subject": _clean(raw.get("matiere")),
        "theme": _clean(raw.get("theme")),
        "rooms": [_clean(room.get("nomSalle")) for room in raw.get("salles") or [] if room.get("nomSalle")],
        "teachers": [name for name in teachers if name],
        "sessionIds": sorted(
            {str(group["codeSession"]) for group in raw.get("participants") or [] if group.get("codeSession")}
        ),
    }


# ------------------------------------------------------------- notifications


def extract_notifications(html: str) -> list[dict[str, Any]]:
    notifications: list[dict[str, Any]] = []
    for item in Adaptor(html).css("ul.notification > li"):
        anchors = item.css(".resume a")
        href = _clean(anchors[0].attrib.get("href")) if anchors else ""
        title = _text(item, ".resume")
        if not title:
            continue
        notifications.append(
            {
                "title": title,
                "url": urljoin(ENT_BASE, href) if href else None,
                "category": _text(item, ".fontNotification.titre"),
                "author": _text(item, ".fontNotification.auteur"),
                "date": _text(item, ".fontNotification.date"),
                "session": _text(item, ".fontNotification.intituleSession"),
            }
        )
    return notifications


# ------------------------------------------------------- dossier de synthèse


def parse_transcript_url(value: str) -> dict[str, str] | None:
    """Paramètres d'une URL de dossier de synthèse, ou None pour toute autre URL."""
    parsed = urlparse(urljoin(ENT_BASE + "/", (value or "").strip()))
    if (parsed.scheme, parsed.netloc.lower(), parsed.path) != ("https", ENT_HOST, "/api/semestre/dossier"):
        return None
    return {key: values[-1] for key, values in parse_qs(parsed.query).items()}


def pdf_text(data: bytes) -> str:
    try:
        pages = [page.extract_text() or "" for page in PdfReader(BytesIO(data)).pages]
    except Exception as exc:  # noqa: BLE001 - pypdf lève des types variés
        raise CesiError(f"PDF illisible : {exc}") from exc
    return "\n".join(line.rstrip() for text in pages for line in text.split("\n") if line.strip())


# ---------------------------------------------------------------------- page


def resolve_page_url(value: str) -> str:
    """Accepte une URL ou un chemin ENT et refuse tout ce qui n'est pas une page."""
    url = urljoin(ENT_BASE + "/", (value or "").strip())
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.netloc.lower() != ENT_HOST:
        raise CesiError(f"Seules les pages https://{ENT_HOST} sont lisibles : {value}")
    path = parsed.path.lower()
    if "%" in path or ";" in path or "//" in path or path.startswith(_FORBIDDEN_PREFIXES):
        raise CesiError(f"Chemin non autorisé : {parsed.path}")
    if "action=" in parsed.query.lower():
        raise CesiError("Les URL d'action sont refusées.")
    return url


def extract_page(html: str, url: str) -> dict[str, Any]:
    page = Adaptor(html)
    main = page.css("#sans_encadres") or page.css("main") or page.css("body")
    title = _text(page, "title")
    text = ""
    links: dict[str, dict[str, str]] = {}
    files: list[dict[str, str]] = []
    if main:
        raw = str(main[0].get_all_text(separator="\n", strip=True))
        text = "\n".join(line for line in (_clean(part) for part in raw.split("\n")) if line)
        for anchor in main[0].css("a"):
            href = _clean(anchor.attrib.get("href"))
            if not href or href.startswith(("#", "javascript:", "mailto:", "tel:")):
                continue
            absolute = urljoin(url, href)
            links.setdefault(absolute, {"text": _clean(anchor.get_all_text(separator=" ")), "url": absolute})
        files = [{"filename": file.filename, "url": file.url} for file in extract_document_files(html)]
    return {"title": title, "text": text, "links": list(links.values()), "files": files}
