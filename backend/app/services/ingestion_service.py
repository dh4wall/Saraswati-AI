"""
Ingestion service — full GraphRAG pipeline:
  ArXiv paper (abstract or PDF full text)
    → chunk text
    → batch-embed chunks via gemini-embedding-001 (768 dims)
    → store in Supabase `papers` + `paper_chunks` (pgvector)
    → upsert Paper, Author, Topic, Project, RELATED_TO in Neo4j
"""

from __future__ import annotations

import asyncio
import io
import logging
import re
from typing import Any

import httpx
from pypdf import PdfReader

from app.core.supabase import get_supabase_admin
from app.services import embedding_service, neo4j_service

logger = logging.getLogger(__name__)


# ── Text chunking ────────────────────────────────────────────────────────────

def _chunk_text(text: str, chunk_size: int = 700, overlap: int = 100) -> list[str]:
    """Split text into overlapping chunks, preferring sentence/word boundaries."""
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return []
    if len(cleaned) <= chunk_size:
        return [cleaned]

    chunks: list[str] = []
    start = 0
    step_floor = max(chunk_size // 2, 100)

    while start < len(cleaned):
        end = min(start + chunk_size, len(cleaned))
        if end < len(cleaned):
            # Prefer breaking at a period or space near the end of the window
            boundary = cleaned.rfind(". ", start + step_floor, end)
            if boundary != -1:
                end = boundary + 1
            else:
                space = cleaned.rfind(" ", start + step_floor, end)
                if space != -1:
                    end = space

        piece = cleaned[start:end].strip()
        if piece:
            chunks.append(piece)

        if end >= len(cleaned):
            break
        start = max(end - overlap, start + 1)

    return chunks


# ── PDF extraction ───────────────────────────────────────────────────────────

async def extract_pdf_text(
    pdf_url: str,
    max_pages: int = 12,
    max_chars: int = 35000,
) -> str:
    """Download an ArXiv PDF and extract text from up to `max_pages` pages."""
    if not pdf_url:
        return ""

    try:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            resp = await client.get(pdf_url, headers={"User-Agent": "Saraswati-AI/0.1"})
            resp.raise_for_status()
            pdf_bytes = resp.content
    except Exception as exc:
        logger.warning("PDF download failed for %s: %s", pdf_url, exc)
        return ""

    def _parse_pdf() -> str:
        reader = PdfReader(io.BytesIO(pdf_bytes))
        pages_text: list[str] = []
        total = 0
        for page in reader.pages[:max_pages]:
            txt = (page.extract_text() or "").strip()
            if not txt:
                continue
            pages_text.append(txt)
            total += len(txt)
            if total >= max_chars:
                break
        return "\n\n".join(pages_text)[:max_chars]

    try:
        text = await asyncio.to_thread(_parse_pdf)
        logger.info("📄 Extracted %d chars from PDF %s", len(text), pdf_url)
        return text
    except Exception as exc:
        logger.warning("PDF text extraction failed for %s: %s", pdf_url, exc)
        return ""


# ── Supabase helpers ─────────────────────────────────────────────────────────

def _get_paper_row_id(arxiv_id: str) -> str | None:
    client = get_supabase_admin()
    result = (
        client.table("papers")
        .select("id")
        .eq("arxiv_id", arxiv_id)
        .limit(1)
        .execute()
    )
    if result.data:
        return result.data[0]["id"]
    return None


async def paper_exists_in_db(arxiv_id: str) -> bool:
    """Return True if the paper is already in the Supabase `papers` table."""
    return await asyncio.to_thread(_get_paper_row_id, arxiv_id) is not None


async def _embed_in_batches(chunks: list[str], batch_size: int = 32) -> list[list[float]]:
    vectors: list[list[float]] = []
    for i in range(0, len(chunks), batch_size):
        batch = chunks[i : i + batch_size]
        batch_vecs = await embedding_service.embed_documents(batch)
        if len(batch_vecs) != len(batch):
            # Fallback to single-item calls if batch embedding partially failed
            for item in batch:
                vectors.append(await embedding_service.embed_text(item))
        else:
            vectors.extend(batch_vecs)
    return vectors


# ── Main ingestion entry points ──────────────────────────────────────────────

async def ingest_paper(
    paper: dict[str, Any],
    project_id: str | None = None,
    include_pdf: bool = False,
    query_topics: list[str] | None = None,
) -> dict[str, Any]:
    """
    Ingest one paper into Supabase (`papers` + `paper_chunks`) and Neo4j.
    - Idempotent for abstract-level ingestion.
    - If `include_pdf=True` and only <=3 abstract chunks exist, upgrades to PDF full text.
    """
    arxiv_id = paper["arxiv_id"]
    client = get_supabase_admin()

    # 1. Ensure paper row exists in Supabase `papers`
    paper_row_id = await asyncio.to_thread(_get_paper_row_id, arxiv_id)
    if paper_row_id is None:
        def _insert_paper() -> str | None:
            res = (
                client.table("papers")
                .insert({
                    "arxiv_id": arxiv_id,
                    "title": paper["title"],
                    "authors": paper.get("authors", []),
                    "abstract": paper.get("abstract") or paper.get("abstract_snippet") or "",
                    "published": paper.get("published"),
                    "pdf_url": paper.get("pdf_url") or "",
                    "categories": paper.get("categories", []),
                })
                .execute()
            )
            return res.data[0]["id"] if res.data else None

        paper_row_id = await asyncio.to_thread(_insert_paper)
        if not paper_row_id:
            logger.error("Failed to insert paper %s into Supabase", arxiv_id)
            return {
                "status": "error",
                "arxiv_id": arxiv_id,
                "paper_id": None,
                "chunks_indexed": 0,
                "mode": "none",
            }
        logger.info("✅ Paper %s inserted — DB id: %s", arxiv_id, paper_row_id)

    # 2. Check existing chunk count
    def _count_chunks() -> int:
        res = (
            client.table("paper_chunks")
            .select("id", count="exact")
            .eq("paper_id", paper_row_id)
            .execute()
        )
        return res.count if res.count is not None else len(res.data or [])

    existing_chunks = await asyncio.to_thread(_count_chunks)
    should_upgrade_to_pdf = include_pdf and existing_chunks <= 3
    chunks_indexed = 0
    mode = "existing"

    if existing_chunks == 0 or should_upgrade_to_pdf:
        source_text = ""
        if include_pdf and paper.get("pdf_url"):
            source_text = await extract_pdf_text(paper["pdf_url"])
            if source_text:
                mode = "fulltext"

        if not source_text:
            source_text = paper.get("abstract") or paper.get("abstract_snippet") or ""
            if source_text:
                mode = "abstract"

        if source_text:
            chunks = _chunk_text(source_text)
            vectors = await _embed_in_batches(chunks)
            chunk_rows = [
                {
                    "paper_id": paper_row_id,
                    "chunk_index": i,
                    "content": chunk,
                    "embedding": vec,
                }
                for i, (chunk, vec) in enumerate(zip(chunks, vectors))
                if vec
            ]

            if chunk_rows:
                def _replace_and_insert() -> None:
                    if existing_chunks > 0:
                        client.table("paper_chunks").delete().eq("paper_id", paper_row_id).execute()
                    client.table("paper_chunks").insert(chunk_rows).execute()

                await asyncio.to_thread(_replace_and_insert)
                chunks_indexed = len(chunk_rows)
                logger.info("✅ Saved %d %s chunks for paper %s", chunks_indexed, mode, arxiv_id)

    # 3. Upsert Neo4j Paper + Author + Topic + Project edges (non-fatal)
    try:
        enriched_paper = {
            **paper,
            "topics": list(paper.get("topics", [])) + list(query_topics or []),
        }
        await neo4j_service.upsert_paper(enriched_paper)
        if query_topics:
            await neo4j_service.upsert_paper_topics(arxiv_id, query_topics)
        if project_id:
            await neo4j_service.upsert_project_paper(project_id, arxiv_id)
    except Exception as exc:
        logger.warning("Neo4j update skipped for %s: %s", arxiv_id, exc)

    return {
        "status": "ok",
        "arxiv_id": arxiv_id,
        "paper_id": paper_row_id,
        "chunks_indexed": chunks_indexed,
        "mode": mode,
    }


async def ingest_papers_batch(
    papers: list[dict[str, Any]],
    project_id: str | None = None,
    query: str | None = None,
) -> list[dict[str, Any]]:
    """
    Ingest a list of papers into Supabase + Neo4j, link RELATED_TO edges,
    and update project paper_count when project_id is a valid UUID.
    """
    if not papers:
        return []

    query_topics = [query] if query else None
    results: list[dict[str, Any]] = []
    arxiv_ids: list[str] = []

    for paper in papers:
        res = await ingest_paper(
            paper,
            project_id=project_id,
            include_pdf=False,
            query_topics=query_topics,
        )
        results.append(res)
        if paper.get("arxiv_id"):
            arxiv_ids.append(paper["arxiv_id"])

    if query and arxiv_ids:
        try:
            await neo4j_service.link_related_papers(arxiv_ids, query)
        except Exception as exc:
            logger.warning("Graph link_related_papers failed (non-fatal): %s", exc)

    if project_id:
        try:
            project_ids = await neo4j_service.get_project_arxiv_ids(project_id)
            if project_ids:
                client = get_supabase_admin()
                await asyncio.to_thread(
                    lambda: client.table("research_projects")
                    .update({"paper_count": len(project_ids)})
                    .eq("id", project_id)
                    .execute()
                )
        except Exception:
            # Non-UUID test project_ids or transient DB errors should not fail ingestion
            pass

    return results
