"""
RAG retrieval service — semantic search over Supabase pgvector `paper_chunks`.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from app.core.supabase import get_supabase_admin
from app.services import embedding_service

logger = logging.getLogger(__name__)


def _format_pgvector(values: list[float]) -> str:
    """Format a float list as a pgvector literal string."""
    return "[" + ",".join(f"{v:.8f}" for v in values) + "]"


async def search_similar_chunks(
    query: str,
    match_count: int = 5,
    match_threshold: float = 0.45,
    arxiv_id: str | None = None,
    arxiv_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """
    Embed `query` and retrieve the top matching chunks from `match_paper_chunks`.
    Returns an empty list on blank query, embedding failure, or missing RPC.
    """
    if not query.strip():
        return []

    query_vec = await embedding_service.embed_query(query)
    if not query_vec:
        logger.warning("Skipping RAG search — query embedding returned empty")
        return []

    payload: dict[str, Any] = {
        "query_embedding": _format_pgvector(query_vec),
        "match_threshold": match_threshold,
        "match_count": max(1, min(match_count, 20)),
        "filter_arxiv_id": arxiv_id,
        "filter_arxiv_ids": arxiv_ids if arxiv_ids else None,
    }

    def _run_rpc() -> list[dict[str, Any]]:
        client = get_supabase_admin()
        resp = client.rpc("match_paper_chunks", payload).execute()
        return resp.data or []

    try:
        rows = await asyncio.to_thread(_run_rpc)
        logger.info("🔎 RAG search: %d chunks matched for '%s'", len(rows), query[:60])
        return rows
    except Exception as exc:
        logger.warning("RAG search failed (did you run docs/supabase_rag_migration.sql?): %s", exc)
        return []
