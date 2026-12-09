"""
Neo4j Aura service — driver singleton + GraphRAG write & retrieval helpers.

Graph model:
  (:Project {project_id})
  (:Paper {arxiv_id, title, published, abstract_snippet, pdf_url, categories})
  (:Author {name})
  (:Topic {name, display_name})

Relationships:
  (:Author)-[:AUTHORED]->(:Paper)
  (:Paper)-[:HAS_TOPIC]->(:Topic)
  (:Topic)-[:CO_MENTIONS]->(:Topic)
  (:Paper)-[:RELATED_TO {query, updated}]->(:Paper)
  (:Project)-[:EXPLORED]->(:Paper)
"""

from __future__ import annotations

import logging
import re
from typing import Any

from neo4j import AsyncGraphDatabase, AsyncDriver
import truststore

from app.core.config import settings

logger = logging.getLogger(__name__)

_driver: AsyncDriver | None = None
_ssl_injected = False


async def get_driver() -> AsyncDriver:
    global _driver, _ssl_injected
    if not _ssl_injected:
        # Use the OS certificate store so neo4j+s:// works reliably on Windows
        truststore.inject_into_ssl()
        _ssl_injected = True
    if _driver is None:
        _driver = AsyncGraphDatabase.driver(
            settings.NEO4J_URI,
            auth=(settings.NEO4J_USER, settings.NEO4J_PASSWORD),
        )
    return _driver


async def close_driver() -> None:
    global _driver
    if _driver:
        await _driver.close()
        _driver = None


async def setup_constraints() -> None:
    """Create uniqueness constraints and indexes (idempotent — safe on every startup)."""
    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        await session.run(
            "CREATE CONSTRAINT paper_arxiv_id IF NOT EXISTS "
            "FOR (p:Paper) REQUIRE p.arxiv_id IS UNIQUE"
        )
        await session.run(
            "CREATE CONSTRAINT author_name IF NOT EXISTS "
            "FOR (a:Author) REQUIRE a.name IS UNIQUE"
        )
        await session.run(
            "CREATE CONSTRAINT topic_name IF NOT EXISTS "
            "FOR (t:Topic) REQUIRE t.name IS UNIQUE"
        )
        await session.run(
            "CREATE CONSTRAINT project_id IF NOT EXISTS "
            "FOR (proj:Project) REQUIRE proj.project_id IS UNIQUE"
        )
        await session.run(
            "CREATE INDEX paper_title_idx IF NOT EXISTS "
            "FOR (p:Paper) ON (p.title)"
        )
    logger.info("✅ Neo4j constraints & indexes ready")


def _normalize_topics(raw_topics: list[str]) -> list[dict[str, str]]:
    """Normalize topic strings into unique {name, display_name} dicts."""
    seen: set[str] = set()
    normalized: list[dict[str, str]] = []
    for raw in raw_topics:
        display = re.sub(r"\s+", " ", (raw or "").strip())
        if not display:
            continue
        key = display.lower()
        if key in seen:
            continue
        seen.add(key)
        normalized.append({"name": key, "display_name": display})
    return normalized


async def upsert_paper(paper: dict[str, Any]) -> None:
    """MERGE a Paper node, its Authors, and its Topics/Categories into Neo4j."""
    arxiv_id = paper["arxiv_id"]
    authors = [a.strip() for a in paper.get("authors", []) if a and a.strip()]
    raw_topics = list(paper.get("categories", [])) + list(paper.get("topics", []))
    topics = _normalize_topics(raw_topics)

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        await session.run(
            """
            MERGE (p:Paper {arxiv_id: $arxiv_id})
            SET p.title            = $title,
                p.published        = $published,
                p.abstract_snippet = $abstract_snippet,
                p.pdf_url          = $pdf_url,
                p.categories       = $categories
            """,
            arxiv_id=arxiv_id,
            title=paper["title"],
            published=paper.get("published") or "",
            abstract_snippet=(paper.get("abstract") or paper.get("abstract_snippet") or "")[:300],
            pdf_url=paper.get("pdf_url") or "",
            categories=paper.get("categories", []),
        )

        if authors:
            await session.run(
                """
                MATCH (p:Paper {arxiv_id: $arxiv_id})
                UNWIND $authors AS author_name
                MERGE (a:Author {name: author_name})
                MERGE (a)-[:AUTHORED]->(p)
                """,
                arxiv_id=arxiv_id,
                authors=authors,
            )

        if topics:
            await session.run(
                """
                MATCH (p:Paper {arxiv_id: $arxiv_id})
                UNWIND $topics AS topic
                MERGE (t:Topic {name: topic.name})
                ON CREATE SET t.display_name = topic.display_name
                MERGE (p)-[:HAS_TOPIC]->(t)
                """,
                arxiv_id=arxiv_id,
                topics=topics,
            )


async def upsert_paper_topics(arxiv_id: str, raw_topics: list[str]) -> None:
    """Attach Topic nodes to an existing Paper and link co-mentioned topics."""
    topics = _normalize_topics(raw_topics)
    if not topics:
        return

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        await session.run(
            """
            MATCH (p:Paper {arxiv_id: $arxiv_id})
            UNWIND $topics AS topic
            MERGE (t:Topic {name: topic.name})
            ON CREATE SET t.display_name = topic.display_name
            MERGE (p)-[:HAS_TOPIC]->(t)
            """,
            arxiv_id=arxiv_id,
            topics=topics,
        )

        if len(topics) >= 2:
            pairs = [
                {"a": topics[i]["name"], "b": topics[j]["name"]}
                for i in range(len(topics))
                for j in range(i + 1, len(topics))
            ]
            await session.run(
                """
                UNWIND $pairs AS pair
                MATCH (t1:Topic {name: pair.a}), (t2:Topic {name: pair.b})
                MERGE (t1)-[r:CO_MENTIONS]-(t2)
                ON CREATE SET r.weight = 1
                ON MATCH SET r.weight = coalesce(r.weight, 0) + 1
                """,
                pairs=pairs,
            )


async def paper_exists(arxiv_id: str) -> bool:
    """Check if a Paper node already exists in the graph."""
    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        result = await session.run(
            "MATCH (p:Paper {arxiv_id: $arxiv_id}) RETURN count(p) AS cnt",
            arxiv_id=arxiv_id,
        )
        record = await result.single()
        return bool(record and record["cnt"] > 0)


async def link_related_papers(arxiv_ids: list[str], query: str) -> None:
    """
    Create RELATED_TO edges between all papers in the same fetch batch.
    Also attaches the normalized query as a Topic node for each paper.
    """
    if not arxiv_ids:
        return

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        if len(arxiv_ids) >= 2:
            pairs = [
                {"a": arxiv_ids[i], "b": arxiv_ids[j]}
                for i in range(len(arxiv_ids))
                for j in range(i + 1, len(arxiv_ids))
            ]
            await session.run(
                """
                UNWIND $pairs AS pair
                MATCH (a:Paper {arxiv_id: pair.a}), (b:Paper {arxiv_id: pair.b})
                MERGE (a)-[r:RELATED_TO]->(b)
                SET r.query = $query,
                    r.updated = timestamp()
                """,
                pairs=pairs,
                query=query,
            )
            logger.info("🔗 Graph: linked %d papers under query '%s'", len(arxiv_ids), query)

    # Link query as a shared Topic so future searches can traverse by concept
    topics = _normalize_topics([query])
    if topics:
        async with driver.session(database=settings.NEO4J_DATABASE) as session:
            await session.run(
                """
                MERGE (t:Topic {name: $topic.name})
                ON CREATE SET t.display_name = $topic.display_name
                WITH t
                UNWIND $arxiv_ids AS aid
                MATCH (p:Paper {arxiv_id: aid})
                MERGE (p)-[:HAS_TOPIC]->(t)
                """,
                topic=topics[0],
                arxiv_ids=arxiv_ids,
            )


async def upsert_project_paper(project_id: str, arxiv_id: str) -> None:
    """Create a Project node (if not exists) and link it to a Paper via EXPLORED edge."""
    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        await session.run(
            """
            MERGE (proj:Project {project_id: $project_id})
            WITH proj
            MATCH (p:Paper {arxiv_id: $arxiv_id})
            MERGE (proj)-[:EXPLORED]->(p)
            """,
            project_id=project_id,
            arxiv_id=arxiv_id,
        )


# ── GraphRAG Read / Retrieval Helpers ────────────────────────────────────────

async def get_project_arxiv_ids(project_id: str) -> list[str]:
    """Return all arxiv_ids linked to a project via EXPLORED edges."""
    if not project_id:
        return []
    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        result = await session.run(
            """
            MATCH (:Project {project_id: $project_id})-[:EXPLORED]->(p:Paper)
            RETURN p.arxiv_id AS arxiv_id
            """,
            project_id=project_id,
        )
        records = await result.data()
        return [r["arxiv_id"] for r in records if r.get("arxiv_id")]


async def get_project_graph_context(project_id: str, limit: int = 10) -> dict[str, Any]:
    """Return a summary of explored papers, top topics, and top authors for a project."""
    if not project_id:
        return {"project_id": project_id, "papers": [], "top_topics": [], "top_authors": []}

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        papers_res = await session.run(
            """
            MATCH (:Project {project_id: $project_id})-[:EXPLORED]->(p:Paper)
            OPTIONAL MATCH (p)-[:HAS_TOPIC]->(t:Topic)
            OPTIONAL MATCH (a:Author)-[:AUTHORED]->(p)
            RETURN p.arxiv_id AS arxiv_id,
                   p.title AS title,
                   p.published AS published,
                   p.abstract_snippet AS abstract_snippet,
                   p.pdf_url AS pdf_url,
                   collect(DISTINCT coalesce(t.display_name, t.name)) AS topics,
                   collect(DISTINCT a.name)[0..4] AS authors
            ORDER BY p.published DESC
            LIMIT $limit
            """,
            project_id=project_id,
            limit=limit,
        )
        papers = await papers_res.data()

        topics_res = await session.run(
            """
            MATCH (:Project {project_id: $project_id})-[:EXPLORED]->(p:Paper)-[:HAS_TOPIC]->(t:Topic)
            RETURN coalesce(t.display_name, t.name) AS topic, count(DISTINCT p) AS paper_count
            ORDER BY paper_count DESC
            LIMIT 10
            """,
            project_id=project_id,
        )
        top_topics = await topics_res.data()

        authors_res = await session.run(
            """
            MATCH (:Project {project_id: $project_id})-[:EXPLORED]->(p:Paper)<-[:AUTHORED]-(a:Author)
            RETURN a.name AS author, count(DISTINCT p) AS paper_count
            ORDER BY paper_count DESC
            LIMIT 10
            """,
            project_id=project_id,
        )
        top_authors = await authors_res.data()

    return {
        "project_id": project_id,
        "papers": papers,
        "top_topics": top_topics,
        "top_authors": top_authors,
    }


async def find_related_papers_in_graph(
    query: str,
    project_id: str | None = None,
    limit: int = 8,
) -> list[dict[str, Any]]:
    """
    Search the knowledge graph by keywords across Paper titles/abstracts, Topics, and Authors,
    expanding 1 hop along RELATED_TO and HAS_TOPIC edges.
    """
    tokens = [
        t for t in re.findall(r"[a-z0-9.\-]+", (query or "").lower())
        if len(t) >= 3
    ]
    if not tokens:
        return []

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        result = await session.run(
            """
            MATCH (p:Paper)
            OPTIONAL MATCH (p)-[:HAS_TOPIC]->(t:Topic)
            OPTIONAL MATCH (a:Author)-[:AUTHORED]->(p)
            OPTIONAL MATCH (proj:Project {project_id: $project_id})-[:EXPLORED]->(p)
            WITH p,
                 collect(DISTINCT coalesce(t.display_name, t.name)) AS topics,
                 collect(DISTINCT a.name) AS authors,
                 (proj IS NOT NULL) AS in_project
            WITH p, topics, authors, in_project,
                 size([tok IN $tokens WHERE toLower(coalesce(p.title, '')) CONTAINS tok]) * 3
                 + size([tok IN $tokens WHERE toLower(coalesce(p.abstract_snippet, '')) CONTAINS tok])
                 + size([tok IN $tokens WHERE any(tp IN topics WHERE toLower(tp) CONTAINS tok)]) * 2
                 + size([tok IN $tokens WHERE any(au IN authors WHERE toLower(au) CONTAINS tok)]) * 2
                 + CASE WHEN in_project THEN 1 ELSE 0 END AS score
            WHERE score > 0
            OPTIONAL MATCH (p)-[:RELATED_TO]-(rel:Paper)
            RETURN p.arxiv_id AS arxiv_id,
                   p.title AS title,
                   p.published AS published,
                   p.abstract_snippet AS abstract_snippet,
                   p.pdf_url AS pdf_url,
                   topics[0..5] AS topics,
                   authors[0..4] AS authors,
                   in_project,
                   score,
                   collect(DISTINCT {arxiv_id: rel.arxiv_id, title: rel.title})[0..3] AS related_papers
            ORDER BY score DESC, p.published DESC
            LIMIT $limit
            """,
            tokens=tokens[:8],
            project_id=project_id or "",
            limit=limit,
        )
        return await result.data()


async def get_paper_neighborhood(arxiv_id: str, limit: int = 6) -> dict[str, Any]:
    """Return a paper's authors, topics, and 1-hop related papers from Neo4j."""
    if not arxiv_id:
        return {"arxiv_id": arxiv_id, "found": False}

    driver = await get_driver()
    async with driver.session(database=settings.NEO4J_DATABASE) as session:
        result = await session.run(
            """
            MATCH (p:Paper {arxiv_id: $arxiv_id})
            OPTIONAL MATCH (a:Author)-[:AUTHORED]->(p)
            OPTIONAL MATCH (p)-[:HAS_TOPIC]->(t:Topic)
            OPTIONAL MATCH (p)-[:RELATED_TO]-(rel1:Paper)
            OPTIONAL MATCH (p)-[:HAS_TOPIC]->(:Topic)<-[:HAS_TOPIC]-(rel2:Paper)
            WHERE rel2.arxiv_id <> p.arxiv_id
            WITH p,
                 collect(DISTINCT a.name)[0..6] AS authors,
                 collect(DISTINCT coalesce(t.display_name, t.name))[0..8] AS topics,
                 collect(DISTINCT {arxiv_id: rel1.arxiv_id, title: rel1.title, via: 'related_batch'})
                 + collect(DISTINCT {arxiv_id: rel2.arxiv_id, title: rel2.title, via: 'shared_topic'}) AS neighbors
            RETURN p.arxiv_id AS arxiv_id,
                   p.title AS title,
                   p.published AS published,
                   authors,
                   topics,
                   [n IN neighbors WHERE n.arxiv_id IS NOT NULL][0..$limit] AS related_papers
            """,
            arxiv_id=arxiv_id,
            limit=limit,
        )
        record = await result.single()
        if not record:
            return {"arxiv_id": arxiv_id, "found": False}
        data = dict(record)
        data["found"] = True
        return data
