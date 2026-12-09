from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from app.core.supabase import get_supabase

router = APIRouter()


class AuthVerifyResponse(BaseModel):
    valid: bool
    user_id: str
    email: str | None = None


@router.post("/verify", response_model=AuthVerifyResponse)
async def verify_token(authorization: str | None = Header(default=None)):
    """Verify a Supabase JWT passed in the Authorization Bearer header."""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")

    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Empty bearer token")

    try:
        sb = get_supabase()
        user_resp = sb.auth.get_user(token)
        if not user_resp or not user_resp.user:
            raise HTTPException(status_code=401, detail="Invalid or expired token")
        return AuthVerifyResponse(
            valid=True,
            user_id=str(user_resp.user.id),
            email=user_resp.user.email,
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=401, detail=f"Token verification failed: {exc}")
