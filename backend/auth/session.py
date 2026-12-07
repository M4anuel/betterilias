from backend.i18n import t
import json
import logging
import re
import secrets
import hashlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import httpx
from bs4 import BeautifulSoup

from backend.config import settings
from backend.coordination import coordinated, atomic_json
from backend.outbound_http import BudgetTransport
from backend.outbound_budget import OutboundUnavailable
from backend.outbound_targets import OutboundTargetRejected
from backend.auth.indicators import authenticated_control

logger = logging.getLogger("ilias.auth")


_LOGIN_URL_TOKENS = ("login.php", "wayf", "eduid", "aai", "shibboleth", "cmd=force_login", "shib_login")


def _extract_profile_field(
    soup: BeautifulSoup,
    input_names: Tuple[str, ...],
    label_tokens: Tuple[str, ...],
) -> Optional[str]:
    """Extract a field value from an ILIAS profile form input or read-only row."""
    for name in input_names:
        el = soup.find("input", attrs={"name": name}) or soup.find("input", attrs={"id": name})
        if el is not None:
            val = (el.get("value") or "").strip()
            if val:
                return val

    # Fall back to read-only form groups / definition lists / table rows
    for container in soup.select(".form-group, .il-input-text, tr, dl"):
        label_el = container.select_one("label, .control-label, th, dt")
        if label_el is None:
            continue
        label_text = re.sub(r"[:*\s]+$", "", label_el.get_text(" ", strip=True)).strip().lower()
        if not any(tok == label_text or tok in label_text for tok in label_tokens):
            continue
        val_el = container.select_one(
            ".ilFormValue, .form-control-static, .il-input-value, dd, td:not(:first-child), div[class*='col-sm-']:not(:first-child), div[class*='col-md-']:not(:first-child)"
        )
        if val_el is not None:
            val = val_el.get_text(" ", strip=True).strip()
            if val:
                return val
    return None


def compute_user_key(
    *,
    user_email: Optional[str] = None,
    ext_account: Optional[str] = None,
    user_login: Optional[str] = None,
    user_id: Optional[str] = None,
) -> Optional[str]:
    """Compute a deterministic, opaque user key from stable ILIAS/SWITCH edu-ID attributes."""
    canonical: Optional[str] = None
    if user_email and user_email.strip():
        canonical = f"email:{user_email.strip().lower()}"
    elif ext_account and ext_account.strip():
        canonical = f"ext:{ext_account.strip().lower()}"
    elif user_login and user_login.strip():
        canonical = f"login:{user_login.strip().lower()}"
    elif user_id and user_id.strip().isdigit():
        canonical = f"uid:{user_id.strip()}"
    if not canonical:
        return None
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def parse_ilias_user_identity(html: str) -> Dict[str, Optional[str]]:
    """Parse stable user identity fields from an ILIAS Personal Profile HTML page."""
    if not html:
        return {}
    soup = BeautifulSoup(html, "html.parser")
    ext_account = _extract_profile_field(
        soup,
        ("ext_account", "usr_ext_account"),
        ("external account", "externes konto", "switch edu-id", "edu-id"),
    )
    user_login = _extract_profile_field(
        soup,
        ("usr_login", "login", "username"),
        ("benutzername", "username", "login"),
    )
    user_email = _extract_profile_field(
        soup,
        ("usr_email", "email"),
        ("e-mail", "email"),
    )
    user_id = _extract_profile_field(soup, ("usr_id", "user_id"), ())
    if not user_id:
        m_uid = re.search(r"rep_search_(\d+)_table_nav", html)
        if m_uid:
            user_id = m_uid.group(1)

    first_name = _extract_profile_field(soup, ("usr_firstname", "firstname"), ("vorname", "first name"))
    last_name = _extract_profile_field(soup, ("usr_lastname", "lastname"), ("nachname", "last name"))
    display_name = " ".join(p for p in (first_name, last_name) if p).strip() or None

    user_key = compute_user_key(
        ext_account=ext_account,
        user_login=user_login,
        user_email=user_email,
        user_id=user_id,
    )
    return {
        "user_key": user_key,
        "ext_account": ext_account,
        "user_login": user_login,
        "user_email": user_email,
        "user_id": user_id,
        "display_name": display_name,
    }


def sanitize_session_id(session_id: Optional[str]) -> str:
    """Sanitize session_id to avoid path traversal."""
    if not session_id:
        return "default"
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", str(session_id)):
        raise ValueError("Invalid session identifier")
    return str(session_id)


class SessionManager:
    """Manages ILIAS session cookies and HTTP client sessions in single- or multi-tenant mode."""

    def __init__(self, session_id: Optional[str] = None, cookie_file: Optional[Path] = None):
        self._session_id = sanitize_session_id(session_id)
        self._cookie_file = cookie_file

    @property
    def session_id(self) -> str:
        return self._session_id

    @property
    def native_view_lock_key(self) -> str:
        native = self.load_cookies().get('PHPSESSID', self.session_id)
        return 'ilias-view:' + hashlib.sha256(native.encode()).hexdigest()

    @property
    def cookie_file(self) -> Path:
        if self._cookie_file:
            return self._cookie_file
        if self._session_id and self._session_id != "default":
            return settings.sessions_path / f"{self._session_id}.json"
        return settings.cookie_path

    @staticmethod
    def generate_session_id() -> str:
        """Generate a cryptographically secure random session ID."""
        return secrets.token_urlsafe(32)

    def _read_data(self) -> Dict[str, Any]:
        if not self.cookie_file.exists():
            return {}
        try:
            with open(self.cookie_file, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            logger.error(f"Failed to read session data from {self.cookie_file}: {e}")
            return {}

    @coordinated(lambda self, *args, **kwargs: "session:" + str(self.cookie_file.resolve()))
    def save_cookies(self, cookies: Dict[str, str], metadata: Optional[Dict[str, Any]] = None) -> None:
        """Save cookies dictionary to JSON file."""
        self.cookie_file.parent.mkdir(parents=True, exist_ok=True)
        current_data = self._read_data()
        merged_meta = current_data.get("metadata", {})
        if metadata:
            merged_meta.update(metadata)
        data = {
            "session_id": self.session_id,
            "saved_at": current_data.get("saved_at") or datetime.now(timezone.utc).isoformat(),
            "last_accessed": datetime.now(timezone.utc).isoformat(),
            "ilias_base_url": settings.ilias_base_url,
            "cookies": cookies,
            "metadata": merged_meta,
        }
        atomic_json(self.cookie_file, data)
        logger.debug("Session cookies saved")

    def load_cookies(self) -> Dict[str, str]:
        """Load cookies dictionary from JSON file."""
        data = self._read_data()
        return data.get("cookies", {})

    @coordinated(lambda self, *args, **kwargs: "session:" + str(self.cookie_file.resolve()))
    def replace_unchanged(self, expected, cookies, metadata) -> bool:
        """Replace a verified snapshot without resurrecting a revoked capability."""
        current = self._read_data()
        if not current.get('cookies') or any(current.get(key) != expected.get(key)
                for key in ('cookies', 'metadata', 'saved_at', 'ilias_base_url')):
            return False
        self.save_cookies(cookies, metadata)
        return True

    def load_metadata(self) -> Dict[str, Any]:
        """Load session metadata."""
        data = self._read_data()
        return data.get("metadata", {})

    @coordinated(lambda self, *args, **kwargs: "session:" + str(self.cookie_file.resolve()))
    def save_metadata(self, metadata: Dict[str, Any]) -> None:
        """Update session metadata."""
        if not self.cookie_file.exists():
            return
        data = self._read_data()
        merged = data.get("metadata", {})
        merged.update(metadata)
        data["metadata"] = merged
        data["last_accessed"] = datetime.now(timezone.utc).isoformat()
        atomic_json(self.cookie_file, data)

    def has_cookies(self) -> bool:
        """Check if cookies file exists and has PHPSESSID."""
        cookies = self.load_cookies()
        return bool(cookies.get("PHPSESSID"))

    @coordinated(lambda self, *args, **kwargs: "session:" + str(self.cookie_file.resolve()))
    def clear_session(self) -> bool:
        """Delete stored cookies file."""
        if self.cookie_file.exists():
            try:
                self.cookie_file.unlink()
                logger.debug("Session cookies cleared")
                return True
            except Exception as e:
                logger.error(f"Failed to delete session file {self.cookie_file}: {e}")
                return False
        return False

    @classmethod
    def cleanup_old_sessions(cls, max_age_hours: int = 72) -> int:
        """Remove sessions that have not been accessed within max_age_hours."""
        count = 0
        sessions_dir = settings.sessions_path
        if not sessions_dir.exists():
            return 0
        now = datetime.now(timezone.utc)
        for p in sessions_dir.glob("*.json"):
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
                last = data.get("last_accessed") or data.get("saved_at")
                if last:
                    dt = datetime.fromisoformat(last)
                    if (now - dt).total_seconds() > max_age_hours * 3600:
                        p.unlink()
                        count += 1
            except Exception:
                pass
        return count

    def get_http_client(self) -> httpx.AsyncClient:
        """Construct an authenticated httpx.AsyncClient with stored cookies and matching User-Agent."""
        raw_cookies = self.load_cookies()
        metadata = self.load_metadata()
        ua = metadata.get("user_agent") or settings.user_agent
        headers = {
            "User-Agent": ua,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "de-CH,de;q=0.9,en-US;q=0.8,en;q=0.7",
            "Referer": settings.ilias_base_url,
        }
        # Filter cookies for RFC 6265 compliance (strip non-auth cookies with characters like |, {}, [])
        cookies = {
            k: v for k, v in raw_cookies.items()
            if isinstance(k, str) and not any(c in k for c in ('{', '}', '|', '[', ']', '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '?', '='))
        }
        scoped_cookies = httpx.Cookies()
        for name, value in cookies.items():
            scoped_cookies.set(name, value, domain=httpx.URL(settings.ilias_base_url).host, path='/')
        return httpx.AsyncClient(
            transport=BudgetTransport('native:' + raw_cookies.get('PHPSESSID', self.session_id)),
            base_url=settings.ilias_base_url,
            cookies=scoped_cookies,
            headers=headers,
            timeout=settings.http_timeout_seconds,
            follow_redirects=True,
        )

    async def verify_session(self) -> Tuple[bool, Optional[str]]:
        verified, message, _ = await self.verify_session_detail()
        return verified, message

    async def verify_session_detail(self) -> Tuple[bool, Optional[str], str]:
        """
        Verify if the stored session is valid by pinging the Personal Desktop.
        Returns authentication, the display message, and a machine-readable state.
        """
        if not self.has_cookies():
            return False, t('Keine Sitzungs-Cookies gefunden. Bitte zuerst auf ilias.unibe.ch anmelden.'), 'missing'

        test_url = f"{settings.ilias_base_url}/ilias.php?baseClass=ilPersonalDesktopGUI"
        async with self.get_http_client() as client:
            try:
                try:
                    response = await client.get(test_url)
                except httpx.TimeoutException:
                    logger.warning("Timeout pinging ilPersonalDesktopGUI, attempting lighter fallback...")
                    response = await client.get(f"{settings.ilias_base_url}/ilias.php", timeout=15.0)
                if response.status_code in (401, 403):
                    return False, t('HTTP {p0} Nicht autorisiert', p0=response.status_code), 'expired' if response.status_code == 401 else 'unverified'
                if response.status_code >= 500:
                    raise OutboundUnavailable()
                if response.status_code != 200:
                    return False, t('Unerwarteter Server-Status {p0}', p0=response.status_code), 'unverified'

                # 1. Check if redirected to login page or switch edu-id
                final_url = str(response.url).lower()
                if any(token in final_url for token in _LOGIN_URL_TOKENS):
                    return False, t('Sitzung abgelaufen oder Weiterleitung zum Login'), 'expired'

                text_lower = response.text.lower()
                soup = BeautifulSoup(response.text, "html.parser")
                # Authenticated pages may contain login/help links or archived
                # "Kein Zugriffsrecht" notices. Prefer the actual user control.
                identity = authenticated_control(response.text) if response.text.strip() else None
                if identity is not None:
                    return True, identity['name'] or self.load_metadata().get('user_name') or t('Angemeldet'), 'verified'

                # 2. Check for login forms or startup screen
                if soup.find("input", {"name": "username"}) and soup.find("input", {"name": "password"}):
                    return False, t('Sitzung abgelaufen: Login-Formular angezeigt'), 'expired'

                if soup.find(id="ilStartupSection") or soup.find(class_="ilStartupSection") or soup.find(id="ilStartupFrame"):
                    return False, t('Sitzung abgelaufen: Startbildschirm angezeigt'), 'expired'

                # 3. Check for positive indicators of an authenticated ILIAS session
                # - User avatar / profile button
                # - Main menu / navigation
                # - Personal desktop container
                user_name = None
                user_elem = (
                    soup.select_one(".il-maincontrols-metabar a.il-user-avatar")
                    or soup.select_one("#il_mbt_usr")
                    or soup.select_one(".ilTopTitle")
                    or soup.select_one("span.il-avatar-initials")
                    or soup.select_one("a.il-user-avatar")
                )
                if user_elem:
                    user_name = user_elem.get_text(strip=True) or user_elem.get("title")

                desktop_present = bool(
                    soup.select_one(".il-view-content")
                    or soup.select_one("#il_mbt_pdesk")
                    or soup.select_one("#ilTab")
                    or soup.find(id="mainspace")
                    or soup.select_one(".il-item-group")
                )

                if user_elem or desktop_present:
                    return True, user_name or t("Angemeldet"), 'verified'

                # 4. If neither user avatar nor desktop is present, verify unauthorized reason
                if (
                    "cmd=force_login" in text_lower
                    or "login.php?client_id=" in text_lower
                    or "login.php?target=" in text_lower
                    or "shib_login.php" in text_lower
                ):
                    return False, t('Sitzung abgelaufen: Login-Aufforderung erkannt'), 'unverified'

                og_title = soup.find("meta", property="og:title")
                og_title_content = og_title.get("content", "").lower() if og_title else ""

                unauth_phrases = [
                    "kein zugriffsrecht",
                    "sitzung abgelaufen",
                    "ihre sitzung ist abgelaufen",
                    "sie sind nicht angemeldet",
                    "session expired",
                    "you are not logged in",
                ]
                if "kein zugriffsrecht" in og_title_content or any(phrase in text_lower for phrase in unauth_phrases):
                    return False, t('Sitzung auf ilias.unibe.ch ist abgelaufen oder nicht angemeldet. Bitte logge dich im Browser auf ilias.unibe.ch ein.'), 'unverified'

                return False, t('ILIAS Dashboard-Struktur konnte nicht verifiziert werden.'), 'unverified'

            except (OutboundUnavailable, OutboundTargetRejected, httpx.NetworkError, httpx.TimeoutException):
                # Neither network failures nor cookie names prove authentication.
                # Preserve existing credentials and surface a retryable error;
                # incoming cookies still need a positive authenticated response.
                raise
            except Exception as e:
                err_msg = str(e).strip()
                if isinstance(e, httpx.TimeoutException) or not err_msg:
                    err_msg = t('Zeitüberschreitung bei der Verbindung zu ilias.unibe.ch. Der Server antwortet verzögert.')
                logger.error(f"Error verifying ILIAS session: {err_msg}")
                return False, t('Verifizierung fehlgeschlagen: {p0}', p0=err_msg), 'unverified'

    def get_user_key(self) -> Optional[str]:
        """Return the cached canonical user_key for this session, if known."""
        return self.load_metadata().get("user_key")

    async def resolve_user_identity(self) -> Dict[str, Optional[str]]:
        """
        Fetch the authenticated user's ILIAS Personal Profile page and extract
        a stable cross-browser user_key and identity attributes.
        Returns {} if unavailable or not authenticated.
        """
        if not self.has_cookies():
            return {}
        profile_url = f"{settings.ilias_base_url}/ilias.php?baseClass=ilDashboardGUI&cmd=jumpToProfile"
        try:
            async with self.get_http_client() as client:
                response = await client.get(profile_url)
            if response.status_code != 200:
                return {}
            final_url = str(response.url).lower()
            if any(token in final_url for token in _LOGIN_URL_TOKENS):
                return {}
            return parse_ilias_user_identity(response.text)
        except Exception as e:
            logger.debug(f"Could not resolve ILIAS user identity: {e}")
            return {}


# Default singleton instance
session_manager = SessionManager()
