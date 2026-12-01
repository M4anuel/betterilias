from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path as ApiPath, status
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.api.deps import get_session_manager
from backend.auth.session import SessionManager
from backend.i18n import t
from backend.observability import audit
from backend.services.user_state import user_state_store

router = APIRouter(prefix="/user", tags=["User State"])


class CustomizationsResponse(BaseModel):
    sync_decision: Literal["unset", "enabled", "disabled"]
    updated_at: Optional[str] = None
    settings: Dict[str, Any] = Field(default_factory=dict)
    conflict_disabled: bool = False


class CustomizationsUpdateRequest(BaseModel):
    sync_decision: Optional[Literal["unset", "enabled", "disabled"]] = None
    expected_decision: Optional[Literal["unset", "enabled", "disabled"]] = None
    settings: Optional[Dict[str, Any]] = None
    replace: bool = False


class FavouriteSportPreference(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    name: str = Field(min_length=1, max_length=200)
    offer_ids: list[int] = Field(default_factory=list, alias="offerIds", max_length=500)

    @field_validator("offer_ids")
    @classmethod
    def validate_offer_ids(cls, values: list[int]) -> list[int]:
        if any(value <= 0 for value in values):
            raise ValueError("Offer IDs must be positive")
        return values


class UnisportReminderPreference(BaseModel):
    id: int = Field(gt=0)
    title: str = Field(max_length=300)
    opens: str = Field(max_length=100)


class UnisportPreferencesPayload(BaseModel):
    sports: list[FavouriteSportPreference] = Field(default_factory=list, max_length=500)
    offers: list[int] = Field(default_factory=list, max_length=5000)
    reminders: list[UnisportReminderPreference] = Field(default_factory=list, max_length=500)
    autoSignIn: list[str] = Field(default_factory=list, max_length=5000)

    @field_validator("offers")
    @classmethod
    def validate_offer_ids(cls, values: list[int]) -> list[int]:
        if any(value <= 0 for value in values):
            raise ValueError("Offer IDs must be positive")
        return values


class UnisportPreferencesResponse(UnisportPreferencesPayload):
    updated_at: Optional[str] = None


class AutologinEntryRequest(BaseModel):
    enabled: bool = True
    metadata: Dict[str, Any] = Field(default_factory=dict)


async def _require_user_key(manager: SessionManager) -> str:
    if manager.session_id == "default" or not manager.has_cookies():
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=t("auth.session_required"))
    user_key = manager.get_user_key()
    if not user_key:
        identity = await manager.resolve_user_identity()
        user_key = identity.get("user_key")
        if user_key:
            updates: Dict[str, Any] = {"user_key": user_key}
            if identity.get("display_name"):
                updates["user_name"] = identity["display_name"]
            manager.save_metadata(updates)
    if not user_key:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=t("User identity could not be resolved for this session."),
        )
    return user_key


@router.get("/customizations", response_model=CustomizationsResponse)
async def get_customizations(manager: SessionManager = Depends(get_session_manager)):
    user_key = await _require_user_key(manager)
    return user_state_store.get_customizations(user_key)


@router.put("/customizations", response_model=CustomizationsResponse)
@audit("user_customizations_update")
async def update_customizations(
    payload: CustomizationsUpdateRequest,
    manager: SessionManager = Depends(get_session_manager),
):
    user_key = await _require_user_key(manager)
    try:
        result = user_state_store.update_customizations(
            user_key,
            sync_decision=payload.sync_decision,
            settings_patch=payload.settings,
            replace=payload.replace,
            expected_decision=payload.expected_decision,
        )
        if result.get("sync_decision") == "enabled":
            from backend.services.calendar_service import calendar_service
            user_tenant = calendar_service._sanitize_tenant_key(f"user_{user_key}")
            if not calendar_service._tenant_path(user_tenant).exists():
                calendar_service.migrate_tenant_state(manager.session_id, user_tenant)
        return result
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))


@router.get("/unisport-preferences", response_model=UnisportPreferencesResponse)
@audit("user_unisport_preferences_get")
async def get_unisport_preferences(manager: SessionManager = Depends(get_session_manager)):
    user_key = await _require_user_key(manager)
    stored = user_state_store.get_unisport_preferences(user_key)
    try:
        return UnisportPreferencesResponse.model_validate(stored)
    except ValueError:
        # Ignore a malformed legacy entry rather than failing the whole UniSport view.
        return UnisportPreferencesResponse()


@router.put("/unisport-preferences", response_model=UnisportPreferencesResponse)
@audit("user_unisport_preferences_put")
async def put_unisport_preferences(
    payload: UnisportPreferencesPayload,
    manager: SessionManager = Depends(get_session_manager),
):
    user_key = await _require_user_key(manager)
    serialized = payload.model_dump(by_alias=True)
    stored = user_state_store.set_unisport_preferences(user_key, preferences=serialized)
    return UnisportPreferencesResponse.model_validate(stored)


@router.get("/autologins")
async def get_autologins(manager: SessionManager = Depends(get_session_manager)):
    user_key = await _require_user_key(manager)
    return {"autologins": user_state_store.get_autologins(user_key)}


@router.put("/autologins/{provider}")
@audit("user_autologin_save")
async def save_autologin(
    payload: AutologinEntryRequest,
    provider: str = ApiPath(pattern=r"^[a-zA-Z0-9_-]{1,64}$"),
    manager: SessionManager = Depends(get_session_manager),
):
    user_key = await _require_user_key(manager)
    autologins = user_state_store.set_autologin(user_key, provider, payload.model_dump())
    return {"autologins": autologins}


@router.delete("/autologins/{provider}")
@audit("user_autologin_delete")
async def delete_autologin(
    provider: str = ApiPath(pattern=r"^[a-zA-Z0-9_-]{1,64}$"),
    manager: SessionManager = Depends(get_session_manager),
):
    user_key = await _require_user_key(manager)
    autologins = user_state_store.delete_autologin(user_key, provider)
    return {"autologins": autologins}
