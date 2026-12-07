import os
import sys
from pathlib import Path
from typing import List, Literal
from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import Field

BASE_DIR = Path(__file__).resolve().parent.parent

class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore"
    )

    app_env: Literal['production', 'development', 'test'] = 'production'
    app_domain: str = Field(default='', max_length=255)
    self_hosted: bool | None = None
    upstream_report_url: str = Field(default='https://betterilias.ch/api/diagnostics/upstream-report', max_length=512)
    allow_upstream_error_sharing: bool = True
    coordination_dir: str = '.coordination'
    # Experimental companion-based SWITCH login; independent of ILIAS sessions.
    unisport_enabled: bool = False
    # Per-worker limit for simultaneously executing automatic-registration rules.
    unisport_autosign_max_concurrent_rules: int = Field(default=8, ge=1, le=64)
    feature_requests_dir: str = '.feature_requests'
    feature_images_max_bytes: int = Field(default=10_000_000_000, ge=1)
    # Private diagnostics; never serve this directory as static content.
    observability_dir: str = '.observability'
    diagnostic_reports_dir: str = '.diagnostic_reports'
    diagnostic_reports_retention_days: int = Field(default=30, ge=1, le=30)
    diagnostic_reports_max_count: int = Field(default=1000, ge=10, le=10000)
    diagnostic_reports_max_mb: int = Field(default=32, ge=16, le=256)
    diagnostic_report_operator_name: str = Field(default='', max_length=120)
    diagnostic_report_privacy_url: str = ''
    log_console_level: Literal['INFO', 'WARNING', 'ERROR', 'OFF'] = 'INFO'
    log_console_format: Literal['human', 'json'] | None = None
    observability_retention_days: int = Field(default=7, ge=1, le=30)
    observability_max_events: int = Field(default=50000, ge=100, le=500000)
    observability_queue_size: int = Field(default=2048, ge=16, le=10000)
    observability_max_mb: int = Field(default=32, ge=4, le=256)
    # Empty disables admin routes. Independent of all student credentials.
    admin_api_key: str = ''
    # Raw pages can contain student data. Capture only with explicit dev consent.
    capture_failed_html: bool = False
    failed_html_retention_hours: int = Field(default=24, ge=1, le=168)
    failed_html_max_files: int = Field(default=20, ge=1, le=100)
    failed_html_max_bytes: int = Field(default=1048576, ge=1024, le=5242880)

    @property
    def coordination_path(self) -> Path:
        return BASE_DIR / self.coordination_dir

    @property
    def observability_path(self) -> Path:
        return BASE_DIR / self.observability_dir

    @property
    def diagnostic_reports_path(self) -> Path:
        return BASE_DIR / self.diagnostic_reports_dir

    @property
    def is_self_hosted(self) -> bool:
        if self.self_hosted is not None:
            return bool(self.self_hosted)
        domain = self.app_domain.strip().lower()
        if domain == 'betterilias.ch' and self.app_env == 'production':
            return False
        return True

    @property
    def console_format(self) -> Literal['human', 'json']:
        if self.log_console_format is not None:
            return self.log_console_format
        if self.app_env == 'test' or 'pytest' in sys.modules or 'PYTEST_CURRENT_TEST' in os.environ:
            return 'json'
        return 'human'

    # ILIAS Configuration
    ilias_base_url: str = "https://ilias.unibe.ch"
    ilias_client_id: str = "ilias3_unibe"
    
    # Storage files and paths
    session_cookie_file: str = "session_cookies.json"
    sessions_dir: str = ".sessions"
    users_dir: str = ".users"
    browser_profile_dir: str = ".browser_profile"
    logs_dir: str = "logs"

    # Server Configuration
    api_host: str = "127.0.0.1"
    api_port: int = 8000
    cors_origins: List[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000"
    ]

    # Playwright Settings
    playwright_headless: bool = False
    playwright_timeout_seconds: int = 240  # 4 minutes to accommodate 2FA / SWITCH edu-ID login
    
    # HTTP Client Configuration
    http_timeout_seconds: float = 30.0
    # Shared across all workers using COORDINATION_DIR, including file streams.
    outbound_max_concurrency: int = Field(default=6, ge=1, le=64)
    outbound_per_session_concurrency: int = Field(default=2, ge=1, le=64)
    outbound_requests_per_second: float = Field(default=5.0, gt=0, le=1000)
    outbound_queue_limit: int = Field(default=512, ge=1, le=10000)
    outbound_per_session_queue_limit: int = Field(default=32, ge=1, le=1000)
    outbound_queue_timeout_seconds: float = Field(default=20.0, gt=0, le=120)
    outbound_read_retries: int = Field(default=2, ge=0, le=3)
    outbound_coalesce_max_bytes: int = Field(default=2_097_152, ge=0, le=8_388_608)
    outbound_media_origins: List[str] = ['https://opencast.unibe.ch', 'https://dist.opencast.unibe.ch']
    outbound_allow_local_ilias: bool = False
    user_agent: str = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    )

    @property
    def cookie_path(self) -> Path:
        p = Path(self.session_cookie_file)
        if not p.is_absolute():
            return BASE_DIR / p
        return p

    @property
    def sessions_path(self) -> Path:
        p = Path(self.sessions_dir)
        if not p.is_absolute():
            return BASE_DIR / p
        return p

    @property
    def users_path(self) -> Path:
        p = Path(self.users_dir)
        if not p.is_absolute():
            return BASE_DIR / p
        return p

    @property
    def browser_profile_path(self) -> Path:
        p = Path(self.browser_profile_dir)
        if not p.is_absolute():
            return BASE_DIR / p
        return p

    @property
    def log_path(self) -> Path:
        p = Path(self.logs_dir)
        if not p.is_absolute():
            return BASE_DIR / p
        return p

settings = Settings()
