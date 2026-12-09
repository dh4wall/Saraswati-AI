"""
Research Agent — Gemini Flash with Hybrid GraphRAG + Tool Calling.
Tools: search_rag | query_graph | fetch_papers | ingest_paper_fulltext | search_web
Streams SSE events: status | text | paper_artifact | suggestion_chips | error | done
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import datetime
from typing import Any, AsyncGenerator

from google import genai
from google.genai import types

from app.core.config import settings
from app.services import (
    arxiv_service,
    ingestion_service,
    neo4j_service,
    rag_service,
    web_search_service,
)

logger = logging.getLogger(__name__)

# ── Gemini client (singleton) ─────────────────────────────────────────────
_client: genai.Client | None = None


def _get_client() -> genai.Client:
    global _client
    if _client is None:
        _client = genai.Client(api_key=settings.GEMINI_API_KEY)
    return _client


# ── System prompt ─────────────────────────────────────────────────────────
SYSTEM_PROMPT = """You are Saraswati, an expert AI research guide and academic partner powered by Hybrid GraphRAG.

Your personality:
- Interactive and engaging — ask clarifying questions to understand the user's background
- Adaptive — if they say "I'm a beginner", simplify; if "PhD student", go deep
- Honest about uncertainty — never fabricate citations or paper claims
- Always cite sources by paper title (and arXiv ID when available) and assess credibility

Workflow when a user asks about a topic or paper:
1. Check existing knowledge FIRST using `search_rag` (semantic vector search over ingested paper chunks) and/or `query_graph` (Neo4j knowledge graph of explored papers, authors, and topics).
2. If the user asks deep/detailed questions about a specific paper (or the currently open paper) and `search_rag` returns little or only abstract chunks, call `ingest_paper_fulltext` for its `arxiv_id`, then call `search_rag` again to read the full PDF chunks.
3. If `search_rag` and `query_graph` do not have enough relevant papers—or the user asks for new/recent papers—call `fetch_papers` to search ArXiv.
4. Use `search_web` when needed to cross-verify claims or gather broader context.
5. Synthesise findings clearly, citing paper titles and assessing each paper's credibility as HIGH / MEDIUM / UNCERTAIN.

Credibility guidelines:
- HIGH: published >=2 years ago, well-cited topic, appears in web sources
- MEDIUM: 1-2 years old OR preprint from known authors/groups
- UNCERTAIN: very recent (<6 months), no web corroboration, or abstract conflicts with query

After EVERY response, end with exactly this JSON block (on its own line):
[CHIPS: ["chip1", "chip2", "chip3"]]

Chip examples: "Explain more simply", "Compare with another approach", "Find newer papers",
"What are the limitations?", "Give me an example", "How does this work in practice?"

Keep responses clear, structured, and concise. Use markdown headers and bullet points."""


# ── Tool declarations ─────────────────────────────────────────────────────
_TOOLS = types.Tool(
    function_declarations=[
        types.FunctionDeclaration(
            name="search_rag",
            description=(
                "Semantic vector search over ingested paper chunks in Supabase pgvector. "
                "Call this FIRST to check already-ingested papers and full-text chunks."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(type=types.Type.STRING, description="Semantic search query"),
                    "top_k": types.Schema(type=types.Type.INTEGER, description="Max chunks to retrieve (default 5)"),
                    "arxiv_id": types.Schema(type=types.Type.STRING, description="Optional arXiv ID to restrict search to one paper"),
                    "project_only": types.Schema(type=types.Type.BOOLEAN, description="If true, restrict search to papers linked to the current project"),
                },
                required=["query"],
            ),
        ),
        types.FunctionDeclaration(
            name="query_graph",
            description=(
                "Query the Neo4j knowledge graph for papers, authors, topics, and relationships "
                "explored in the current project or related to a topic/paper."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(type=types.Type.STRING, description="Topic, concept, or author keywords to search in the graph"),
                    "arxiv_id": types.Schema(type=types.Type.STRING, description="Optional arXiv ID to inspect its 1-hop graph neighborhood"),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="fetch_papers",
            description="Search ArXiv for academic papers when the local knowledge base/graph needs new papers.",
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(type=types.Type.STRING, description="ArXiv search query"),
                    "max_results": types.Schema(type=types.Type.INTEGER, description="Number of papers to highlight (default 4)"),
                },
                required=["query"],
            ),
        ),
        types.FunctionDeclaration(
            name="ingest_paper_fulltext",
            description=(
                "Download and index the full PDF text of an ArXiv paper into pgvector + Neo4j "
                "so `search_rag` can answer detailed questions from its body sections."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "arxiv_id": types.Schema(type=types.Type.STRING, description="ArXiv paper ID (e.g. 1706.03762v7)"),
                },
                required=["arxiv_id"],
            ),
        ),
        types.FunctionDeclaration(
            name="search_web",
            description="Search the web to verify information or get additional context about a topic.",
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(type=types.Type.STRING, description="Web search query"),
                },
                required=["query"],
            ),
        ),
    ]
)


# ── Credibility + ranking ─────────────────────────────────────────────────
def _assess_credibility(paper: dict[str, Any]) -> str:
    """Heuristic credibility based on publication year."""
    published = paper.get("published") or ""
    try:
        year = int(published[:4]) if published else 0
    except ValueError:
        year = 0
    age = datetime.now().year - year
    if age >= 2:
        return "HIGH"
    elif age >= 1:
        return "MEDIUM"
    return "UNCERTAIN"


def _score_paper(paper: dict[str, Any], query: str) -> float:
    """Score a paper for relevance/quality (higher = better)."""
    score = 0.0
    q_words = set(query.lower().split())
    title = (paper.get("title") or "").lower()
    abstract = (paper.get("abstract") or paper.get("abstract_snippet") or "").lower()

    score += sum(2.0 for w in q_words if w in title)
    score += sum(0.5 for w in q_words if w in abstract)
    cred = _assess_credibility(paper)
    score += {"HIGH": 3.0, "MEDIUM": 1.5, "UNCERTAIN": 0.0}[cred]
    published = paper.get("published") or ""
    try:
        year = int(published[:4]) if published else 2000
        score += max(0, (year - 2015) * 0.2)
    except ValueError:
        pass
    return score


def _rank_papers(papers: list[dict[str, Any]], query: str, top_n: int = 3) -> list[dict[str, Any]]:
    """Return top_n papers sorted by score descending."""
    scored = sorted(papers, key=lambda p: _score_paper(p, query), reverse=True)
    return scored[:top_n]


def _spawn_background_ingest(papers: list[dict[str, Any]], query: str, project_id: str) -> None:
    """Fire-and-forget ingestion into Supabase pgvector + Neo4j with safe error logging."""
    async def _run() -> None:
        try:
            await ingestion_service.ingest_papers_batch(
                papers,
                project_id=project_id,
                query=query,
            )
        except Exception as exc:
            logger.warning("Background ingestion failed (non-fatal): %s", exc)

    asyncio.create_task(_run())


# ── Model fallback list (tried in order) ─────────────────────────────────
_MODELS = [
    "gemini-3.5-flash",       # primary: reliable tool calling & reasoning
    "gemini-3.5-flash-lite",  # fallback 1: lighter quota bucket
    "gemini-3.6-flash",       # fallback 2: secondary flash bucket
]


def _generate_with_retry(client: genai.Client, contents, config, max_retries: int = 2):
    """Try each model in _MODELS with exponential backoff on transient/quota errors."""
    import time
    last_exc: Exception | None = None

    for model in _MODELS:
        for attempt in range(max_retries):
            try:
                return client.models.generate_content(
                    model=model,
                    contents=contents,
                    config=config,
                )
            except Exception as exc:
                msg = str(exc)
                if "404" in msg or "NOT_FOUND" in msg:
                    logger.warning("Model %s unavailable (%s), trying next…", model, exc.__class__.__name__)
                    last_exc = exc
                    break
                if "503" in msg or "UNAVAILABLE" in msg or "429" in msg or "RESOURCE_EXHAUSTED" in msg:
                    wait = 2 ** attempt
                    logger.warning("Model %s attempt %d failed (%s), retrying in %ds…", model, attempt + 1, exc.__class__.__name__, wait)
                    time.sleep(wait)
                    last_exc = exc
                    continue
                raise
        logger.warning("Switching away from model %s, trying next…", model)

    raise last_exc or RuntimeError("All models and retries exhausted")


# ── History windowing ─────────────────────────────────────────────────────
_MAX_FULL_TURNS = 12
_MAX_CHAR_OLDER = 400


def _window_history(history: list[dict[str, str]]) -> list[dict[str, str]]:
    """Keep recent messages in full and truncate older assistant turns to save tokens."""
    if len(history) <= _MAX_FULL_TURNS:
        return history

    older = history[:-_MAX_FULL_TURNS]
    recent = history[-_MAX_FULL_TURNS:]

    compressed = []
    truncated = False
    for msg in older:
        if msg.get("role") == "assistant" and len(msg.get("content", "")) > _MAX_CHAR_OLDER:
            compressed.append({
                "role": "assistant",
                "content": msg["content"][:_MAX_CHAR_OLDER] + "… [truncated for context efficiency]",
            })
            truncated = True
        else:
            compressed.append(msg)

    if truncated:
        compressed.append({
            "role": "user",
            "content": "[CONTEXT NOTE: Earlier assistant messages were summarised to save tokens. "
                       "The conversation topic and user preferences are preserved above.]",
        })

    return compressed + recent


# ── Main streaming generator ──────────────────────────────────────────────
async def run_research_stream(
    message: str,
    history: list[dict[str, str]],
    project_id: str,
    active_paper: dict[str, Any] | None = None,
) -> AsyncGenerator[str, None]:
    """
    Async generator yielding SSE-formatted data lines: `data: <json>\\n\\n`.
    """
    client = _get_client()

    system_prompt = SYSTEM_PROMPT
    if active_paper:
        cred = active_paper.get("credibility", "UNCERTAIN")
        authors = ", ".join(active_paper.get("authors", [])[:3]) or "Unknown"
        year = (active_paper.get("published") or "")[:4] or "?"
        abstract = (active_paper.get("abstract_snippet") or "")[:600]
        system_prompt += (
            f"\n\n---\n## 📄 CURRENTLY OPEN PAPER\n"
            f"The user has this paper open in the viewer. For detailed questions about it, "
            f"check `search_rag` with `arxiv_id=\"{active_paper.get('arxiv_id', '')}\"` "
            f"(and call `ingest_paper_fulltext` if full-text chunks are not indexed yet).\n\n"
            f"**arXiv ID:** {active_paper.get('arxiv_id', 'Unknown')}\n"
            f"**Title:** {active_paper.get('title', 'Unknown')}\n"
            f"**Authors:** {authors}\n"
            f"**Year:** {year}  |  **Credibility:** {cred}\n"
            f"**Abstract:** {abstract}\n"
            f"**Categories:** {', '.join(active_paper.get('categories', []))}\n"
            f"---"
        )

    windowed_history = _window_history(history)
    contents: list[types.Content] = []
    for msg in windowed_history:
        role = "user" if msg.get("role") == "user" else "model"
        contents.append(types.Content(
            role=role,
            parts=[types.Part(text=msg.get("content", ""))],
        ))
    contents.append(types.Content(
        role="user",
        parts=[types.Part(text=message)],
    ))

    config = types.GenerateContentConfig(
        tools=[_TOOLS],
        system_instruction=system_prompt,
        temperature=0.7,
    )

    try:
        MAX_TOOL_ROUNDS = 4
        final_resp = None

        for _round in range(MAX_TOOL_ROUNDS):
            resp = await asyncio.to_thread(_generate_with_retry, client, contents, config)
            candidate = resp.candidates[0]
            parts = candidate.content.parts if candidate.content else []

            fn_calls = [p for p in parts if p.function_call]
            if not fn_calls:
                final_resp = resp
                break

            contents.append(candidate.content)
            fn_responses: list[types.Part] = []

            for part in fn_calls:
                fc = part.function_call
                fn_name = fc.name
                fn_args = dict(fc.args or {})

                if fn_name == "search_rag":
                    query = fn_args.get("query", message)
                    top_k = int(fn_args.get("top_k") or 5)
                    arxiv_id = fn_args.get("arxiv_id")
                    project_only = bool(fn_args.get("project_only", False))

                    yield f"data: {json.dumps({'type': 'status', 'content': f'🧠 Searching knowledge base: {query}'})}\n\n"

                    project_arxiv_ids: list[str] | None = None
                    if project_only:
                        try:
                            project_arxiv_ids = await neo4j_service.get_project_arxiv_ids(project_id)
                        except Exception as exc:
                            logger.warning("Project paper lookup failed: %s", exc)
                            project_arxiv_ids = []

                    if project_only and not project_arxiv_ids:
                        chunks = []
                    else:
                        chunks = await rag_service.search_similar_chunks(
                            query=query,
                            match_count=top_k,
                            arxiv_id=arxiv_id,
                            arxiv_ids=project_arxiv_ids,
                        )

                    yield f"data: {json.dumps({'type': 'status', 'content': f'📚 Retrieved {len(chunks)} matching chunks'})}\n\n"
                    fn_responses.append(types.Part(
                        function_response=types.FunctionResponse(
                            name=fn_name,
                            response={
                                "chunks": [
                                    {
                                        "arxiv_id": c.get("arxiv_id"),
                                        "title": c.get("title"),
                                        "published": c.get("published"),
                                        "similarity": round(float(c.get("similarity", 0.0)), 3),
                                        "content": c.get("content"),
                                    }
                                    for c in chunks
                                ]
                            },
                        )
                    ))

                elif fn_name == "query_graph":
                    query = fn_args.get("query", "")
                    arxiv_id = fn_args.get("arxiv_id") or (active_paper.get("arxiv_id") if active_paper else None)
                    yield f"data: {json.dumps({'type': 'status', 'content': '🕸️ Querying knowledge graph…'})}\n\n"

                    graph_payload: dict[str, Any] = {}
                    try:
                        graph_payload["project_context"] = await neo4j_service.get_project_graph_context(project_id, limit=8)
                        if arxiv_id:
                            graph_payload["paper_neighborhood"] = await neo4j_service.get_paper_neighborhood(arxiv_id, limit=6)
                        if query:
                            graph_payload["related_papers"] = await neo4j_service.find_related_papers_in_graph(
                                query, project_id=project_id, limit=6
                            )
                    except Exception as exc:
                        logger.warning("Graph query failed (non-fatal): %s", exc)
                        graph_payload["error"] = str(exc)

                    fn_responses.append(types.Part(
                        function_response=types.FunctionResponse(
                            name=fn_name,
                            response=graph_payload,
                        )
                    ))

                elif fn_name == "fetch_papers":
                    query = fn_args.get("query", message)
                    top_n = min(max(int(fn_args.get("max_results") or 3), 1), 5)

                    yield f"data: {json.dumps({'type': 'status', 'content': f'🔍 Scanning ArXiv for: {query}'})}\n\n"
                    all_papers = await arxiv_service.search_papers(query, max_results=10)

                    top_papers = _rank_papers(all_papers, query, top_n=top_n)
                    yield f"data: {json.dumps({'type': 'status', 'content': f'✅ Selected top {len(top_papers)} of {len(all_papers)} papers'})}\n\n"

                    for paper in top_papers:
                        credibility = _assess_credibility(paper)
                        paper_with_snippet = {
                            **paper,
                            "abstract_snippet": (paper.get("abstract") or "")[:400],
                            "credibility": credibility,
                        }
                        yield f"data: {json.dumps({'type': 'paper_artifact', 'paper': paper_with_snippet})}\n\n"

                    # Ingest ALL fetched papers into Supabase pgvector + Neo4j in background
                    _spawn_background_ingest(all_papers, query, project_id)

                    fn_responses.append(types.Part(
                        function_response=types.FunctionResponse(
                            name=fn_name,
                            response={
                                "papers": [
                                    {
                                        "arxiv_id": p["arxiv_id"],
                                        "title": p["title"],
                                        "year": (p.get("published") or "")[:4],
                                        "abstract_snippet": (p.get("abstract") or "")[:300],
                                    }
                                    for p in top_papers
                                ]
                            },
                        )
                    ))

                elif fn_name == "ingest_paper_fulltext":
                    arxiv_id = fn_args.get("arxiv_id") or (active_paper.get("arxiv_id") if active_paper else "")
                    yield f"data: {json.dumps({'type': 'status', 'content': f'📄 Indexing full PDF for {arxiv_id}…'})}\n\n"

                    paper_data = await arxiv_service.get_paper_by_id(arxiv_id)
                    if paper_data is None and active_paper and active_paper.get("arxiv_id") == arxiv_id:
                        paper_data = {
                            **active_paper,
                            "abstract": active_paper.get("abstract_snippet", ""),
                            "pdf_url": active_paper.get("pdf_url") or f"https://arxiv.org/pdf/{arxiv_id}",
                        }

                    if paper_data is None:
                        ingest_res: dict[str, Any] = {"status": "not_found", "arxiv_id": arxiv_id, "chunks_indexed": 0}
                    else:
                        ingest_res = await ingestion_service.ingest_paper(
                            paper_data,
                            project_id=project_id,
                            include_pdf=True,
                        )

                    fn_responses.append(types.Part(
                        function_response=types.FunctionResponse(
                            name=fn_name,
                            response=ingest_res,
                        )
                    ))

                elif fn_name == "search_web":
                    query = fn_args.get("query", message)
                    yield f"data: {json.dumps({'type': 'status', 'content': f'🌐 Verifying via web: {query}'})}\n\n"
                    web_results = await web_search_service.search_web(query, max_results=3)

                    fn_responses.append(types.Part(
                        function_response=types.FunctionResponse(
                            name=fn_name,
                            response={"results": web_results},
                        )
                    ))

            # Gemini API expects role="user" for function responses
            contents.append(types.Content(
                role="user",
                parts=fn_responses,
            ))

        if final_resp is None:
            final_resp = await asyncio.to_thread(
                _generate_with_retry,
                client,
                contents,
                types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    temperature=0.7,
                ),
            )

        raw_text = ""
        if final_resp.candidates and final_resp.candidates[0].content:
            for part in final_resp.candidates[0].content.parts:
                if part.text:
                    raw_text += part.text

        chips: list[str] = []
        chips_match = re.search(r"\[CHIPS:\s*(\[.*?\])\]", raw_text, re.DOTALL)
        if chips_match:
            try:
                chips = json.loads(chips_match.group(1))
            except json.JSONDecodeError:
                pass
            raw_text = raw_text[:chips_match.start()].rstrip()

        for line in raw_text.split("\n"):
            yield f"data: {json.dumps({'type': 'text', 'content': line + chr(10)})}\n\n"

        if chips:
            yield f"data: {json.dumps({'type': 'suggestion_chips', 'chips': chips})}\n\n"
        else:
            yield f"data: {json.dumps({'type': 'suggestion_chips', 'chips': ['Explain more simply', 'Find related papers', 'Compare approaches']})}\n\n"

    except Exception as exc:
        logger.error("Research agent error: %s", exc, exc_info=True)
        yield f"data: {json.dumps({'type': 'error', 'content': f'Something went wrong: {exc}'})}\n\n"

    finally:
        yield f"data: {json.dumps({'type': 'done'})}\n\n"


# ── Critique Agent ───────────────────────────────────────────────────────────

DEFAULT_CRITIQUE_GUIDELINES = [
    "Structure & Narrative Flow: Logical progression from Abstract → Introduction → Methodology → Results/Discussion → Conclusion.",
    "Technical Rigor & Claims: Every technical claim is precise, falsifiable, and clearly justified without vague hand-waving.",
    "Citations & Evidence Grounding: Claims and prior work are properly attributed (e.g., \\cite{...}) and not fabricated.",
    "Clarity & Academic Tone: Concise, formal academic prose free of redundancy or informal phrasing.",
    "LaTeX & Formatting Quality: Valid LaTeX structure, proper math environments, figure/table captions, and section hierarchy.",
]


async def run_critique_stream(
    project_id: str,
    title: str,
    content: str,
    format_mode: str = "latex",
    custom_guidelines: str | None = None,
) -> AsyncGenerator[str, None]:
    """
    Evaluate a paper draft against default academic rubric properties and
    optional strict user-defined guidelines. Streams SSE events.
    """
    client = _get_client()
    default_list = "\n".join(f"- {item}" for item in DEFAULT_CRITIQUE_GUIDELINES)
    has_custom = bool(custom_guidelines and custom_guidelines.strip())

    system_prompt = (
        "You are Saraswati's Senior Academic Peer Reviewer & Critique Agent.\n"
        "Evaluate the user's paper draft thoroughly, constructively, and honestly.\n\n"
        "Always evaluate these default criteria:\n"
        f"{default_list}\n\n"
        "Format your review in clean Markdown with:\n"
        "1. **Overall Score (X/10)** and a 2-sentence executive summary.\n"
        "2. **Evaluation Table** (`| Criterion | Status | Feedback |`) covering each default property"
        + (" and each strict user guideline.\n" if has_custom else ".\n")
        + "3. **Priority Fixes** — concrete, actionable edits (include exact replacement LaTeX/text snippets where helpful).\n"
    )

    if has_custom:
        system_prompt += (
            "\n4. **Strict User Guidelines Audit** — check EVERY user-specified guideline below "
            "and mark each as **PASS**, **PARTIAL**, or **FAIL** with exact remediation steps."
        )

    user_prompt = (
        f"**Project ID:** {project_id}\n"
        f"**Paper Title:** {title or 'Untitled Paper'}\n"
        f"**Editor Format:** {format_mode}\n"
    )
    if has_custom:
        user_prompt += f"\n**STRICT USER GUIDELINES TO ENFORCE:**\n{custom_guidelines.strip()}\n"

    user_prompt += f"\n**DRAFT CONTENT:**\n```{format_mode}\n{content[:12000]}\n```"

    try:
        yield f"data: {json.dumps({'type': 'status', 'content': '📝 Critique Agent reviewing draft…'})}\n\n"
        resp = await asyncio.to_thread(
            _generate_with_retry,
            client,
            [types.Content(role="user", parts=[types.Part(text=user_prompt)])],
            types.GenerateContentConfig(
                system_instruction=system_prompt,
                temperature=0.4,
            ),
        )

        raw_text = ""
        if resp.candidates and resp.candidates[0].content:
            for part in resp.candidates[0].content.parts:
                if part.text:
                    raw_text += part.text

        for line in raw_text.split("\n"):
            yield f"data: {json.dumps({'type': 'text', 'content': line + chr(10)})}\n\n"

    except Exception as exc:
        logger.error("Critique agent error: %s", exc, exc_info=True)
        yield f"data: {json.dumps({'type': 'error', 'content': f'Critique failed: {exc}'})}\n\n"

    finally:
        yield f"data: {json.dumps({'type': 'done'})}\n\n"
