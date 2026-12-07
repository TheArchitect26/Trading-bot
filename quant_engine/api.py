"""Standalone FastAPI REST server for optional containerized deployment of QuantPilot Python Quant Engine."""
from __future__ import annotations
import hmac
import os
from typing import Any, Dict, Optional

try:
    from fastapi import FastAPI, Header, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
except ImportError:  # Allows importing module without FastAPI in minimal environments
    FastAPI = None  # type: ignore

from .worker import handle_request

if FastAPI is not None:
    app = FastAPI(title="QuantPilot Quantitative Engine", version="2.0.0", docs_url=None, redoc_url=None)
    raw_origins = os.environ.get("PYTHON_ENGINE_CORS_ORIGINS", "http://localhost:3000")
    allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip() and o.strip() != "*"]
    if allowed_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_origins,
            allow_methods=["GET", "POST"],
            allow_headers=["Content-Type", "X-Engine-Token"],
        )

    def _verify_token(provided: Optional[str]) -> None:
        expected = os.environ.get("PYTHON_ENGINE_TOKEN", "").strip()
        if not expected:
            return
        if not provided or not hmac.compare_digest(provided.strip(), expected):
            raise HTTPException(status_code=401, detail="Unauthorized engine request")

    @app.get("/health")
    def health() -> Dict[str, Any]:
        return handle_request("health", {})

    @app.post("/rpc/{method}")
    def rpc(
        method: str,
        params: Dict[str, Any],
        x_engine_token: Optional[str] = Header(default=None),
    ) -> Dict[str, Any]:
        _verify_token(x_engine_token)
        if not method.replace("_", "").isalnum() or len(method) > 64:
            raise HTTPException(status_code=400, detail="Invalid RPC method name")
        try:
            return {"ok": True, "result": handle_request(method, params)}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception:
            raise HTTPException(status_code=500, detail="Quantitative engine calculation failed")
