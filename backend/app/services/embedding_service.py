"""
Embedding service — Gemini gemini-embedding-001 (768 dims).
Provides document, query, and batch embedding helpers for RAG.
"""

from __future__ import annotations

import asyncio
import logging

from google import genai
from google.genai import types

from app.core.config import settings

logger = logging.getLogger(__name__)

EMBEDDING_MODEL = "gemini-embedding-001"
EMBEDDING_DIMS = 768

_client: genai.Client | None = None


def _get_client() -> genai.Client:
    global _client
    if _client is None:
        _client = genai.Client(api_key=settings.GEMINI_API_KEY)
    return _client


async def _embed_batch(texts: list[str], task_type: str) -> list[list[float]]:
    """Embed one or more strings with the requested Gemini retrieval task type."""
    if not texts:
        return []

    def _sync_embed() -> list[list[float]]:
        client = _get_client()
        result = client.models.embed_content(
            model=EMBEDDING_MODEL,
            contents=texts if len(texts) > 1 else texts[0],
            config=types.EmbedContentConfig(
                task_type=task_type,
                output_dimensionality=EMBEDDING_DIMS,
            ),
        )
        return [list(emb.values) for emb in result.embeddings]

    try:
        return await asyncio.to_thread(_sync_embed)
    except Exception as exc:
        logger.error("Embedding failed (%s): %s", task_type, exc)
        return []


async def embed_text(text: str) -> list[float]:
    """Embed a single document chunk using RETRIEVAL_DOCUMENT (768 dims)."""
    if not text.strip():
        return []
    vectors = await _embed_batch([text], "RETRIEVAL_DOCUMENT")
    return vectors[0] if vectors else []


async def embed_query(text: str) -> list[float]:
    """Embed a search query using RETRIEVAL_QUERY (768 dims)."""
    if not text.strip():
        return []
    vectors = await _embed_batch([text], "RETRIEVAL_QUERY")
    return vectors[0] if vectors else []


async def embed_documents(texts: list[str]) -> list[list[float]]:
    """Batch-embed multiple document chunks using RETRIEVAL_DOCUMENT (768 dims)."""
    cleaned = [t for t in texts if t and t.strip()]
    if not cleaned:
        return []
    return await _embed_batch(cleaned, "RETRIEVAL_DOCUMENT")
