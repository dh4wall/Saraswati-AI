"""
Papers router — paper discovery & recommendations.
"""

from __future__ import annotations

import logging
import random
from typing import Any

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query
from pydantic import BaseModel

from app.services import arxiv_service, ingestion_service

logger = logging.getLogger(__name__)
router = APIRouter()


class PaperIngestRequest(BaseModel):
    arxiv_id: str
    title: str | None = None
    authors: list[str] = []
    abstract: str | None = None
    published: str | None = None
    pdf_url: str | None = None
    categories: list[str] = []
    project_id: str | None = None
    include_pdf: bool = True


def _deduplicate(papers: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove duplicate papers by arxiv_id, preserving order."""
    seen: set[str] = set()
    unique = []
    for p in papers:
        aid = p.get("arxiv_id", "")
        if aid and aid not in seen:
            seen.add(aid)
            unique.append(p)
    return unique


def _format_for_response(paper: dict[str, Any]) -> dict[str, Any]:
    """Trim paper dict to only the fields we send to the frontend."""
    abstract = paper.get("abstract") or ""
    return {
        "arxiv_id": paper.get("arxiv_id"),
        "title": paper.get("title"),
        "authors": paper.get("authors", [])[:4],          # cap at 4 authors
        "abstract_snippet": abstract[:300].rstrip() + ("…" if len(abstract) > 300 else ""),
        "published": paper.get("published"),
        "pdf_url": paper.get("pdf_url"),
        "categories": paper.get("categories", [])[:3],    # cap at 3 categories
    }


@router.get(
    "/recommendations",
    summary="Get AI-recommended papers based on interests",
    response_model=list[dict],
)
async def get_recommendations(
    background_tasks: BackgroundTasks,
    interests: str = Query(
        "Machine Learning",
        description="Comma-separated list of research interests",
    ),
    limit: int = Query(4, ge=1, le=12, description="Number of papers to return"),
    refresh: bool = Query(False, description="Bypass cache and fetch fresh papers from ArXiv"),
) -> list[dict[str, Any]]:
    """
    Fetches paper recommendations from ArXiv based on user interests.
    Uses a DB cache (recommendation_cache) to avoid redundant ArXiv hits.
    """
    topics = [t.strip() for t in interests.split(",") if t.strip()]
    if not topics:
        return []
    
    # Normalize topics for cache key
    cache_key = ",".join(sorted(topics)).lower()
    
    # 1. Try Cache First
    from app.core.supabase import get_supabase
    sb = get_supabase()
    from datetime import datetime, timedelta
    
    if not refresh:
        try:
            # We look for a cache entry less than 24 hours old
            threshold = (datetime.utcnow() - timedelta(hours=24)).isoformat()
            cache_resp = (
                sb.table("recommendation_cache")
                .select("papers, created_at")
                .eq("interests", cache_key)
                .gt("created_at", threshold)
                .execute()
            )
            if cache_resp.data:
                logger.info("Serving paper recommendations from cache for: %s", cache_key)
                cached_papers = cache_resp.data[0]["papers"]
                return cached_papers[:limit]
        except Exception as exc:
            logger.warning("Cache check failed: %s", exc)

    # 2. Cache Miss (or explicit refresh): Fetch from ArXiv per interest and interleave
    per_topic_buckets: list[list[dict[str, Any]]] = []
    for topic in topics[:5]:
        fetched = await arxiv_service.search_papers(
            topic,
            max_results=8 if refresh else 5,
            sort_by_recent=True,
        )
        if refresh and len(fetched) > 1:
            random.shuffle(fetched)
        per_topic_buckets.append(fetched)

    # Round-robin interleave across all user interests so one topic doesn't monopolize the feed
    interleaved: list[dict[str, Any]] = []
    max_bucket_len = max((len(b) for b in per_topic_buckets), default=0)
    for idx in range(max_bucket_len):
        for bucket in per_topic_buckets:
            if idx < len(bucket):
                interleaved.append(bucket[idx])

    unique_papers = _deduplicate(interleaved)
    formatted_papers = [_format_for_response(p) for p in unique_papers]

    # 3. Update Cache (Upsert)
    try:
        sb.table("recommendation_cache").upsert({
            "interests": cache_key,
            "papers": formatted_papers,
            "created_at": datetime.utcnow().isoformat()
        }).execute()
        logger.info("Updated paper cache for: %s", cache_key)
    except Exception as exc:
        logger.error("Failed to update cache: %s", exc)

    # 4. Background Ingestion
    background_tasks.add_task(
        ingestion_service.ingest_papers_batch,
        unique_papers[:limit],
        None,
        topics[0] if topics else None,
    )

    return formatted_papers[:limit]


@router.post("/ingest", summary="Ingest a paper (abstract or PDF full text) into RAG + Neo4j")
async def ingest_single_paper(body: PaperIngestRequest) -> dict[str, Any]:
    """
    On-demand paper ingestion endpoint.
    Fetches metadata from ArXiv if only `arxiv_id` is provided, extracts PDF text
    when `include_pdf=True`, stores chunks in Supabase pgvector, and updates Neo4j.
    """
    paper_data: dict[str, Any] | None = None
    if not body.title or not body.pdf_url:
        paper_data = await arxiv_service.get_paper_by_id(body.arxiv_id)

    if paper_data is None:
        if not body.title:
            raise HTTPException(status_code=404, detail=f"Paper '{body.arxiv_id}' not found on ArXiv")
        paper_data = {
            "arxiv_id": body.arxiv_id,
            "title": body.title,
            "authors": body.authors,
            "abstract": body.abstract or "",
            "published": body.published,
            "pdf_url": body.pdf_url or f"https://arxiv.org/pdf/{body.arxiv_id}",
            "categories": body.categories,
        }

    return await ingestion_service.ingest_paper(
        paper_data,
        project_id=body.project_id,
        include_pdf=body.include_pdf,
    )
