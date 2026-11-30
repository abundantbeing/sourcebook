---
name: research-notebook
description: Use SourceBook notebooks for strictly source-grounded answers, note-taking, tabular data analysis, and Studio artifact generation. Load when the user references a SourceBook notebook or asks to answer from their uploaded sources.
---

# SourceBook Research Notebook Workflow

1. Call `sourcebook_list_notebooks` to find the target notebook ID (`nb_...`).
2. Call `sourcebook_search(notebook, query, k=8)` (hybrid semantic + BM25 retrieval) and ground every factual claim ONLY in the returned chunks.
3. Cite passages cleanly. In Hermes Desktop, transcript directives must occupy their own paragraph, so place a compact sources block at the end of your reply using one line per cited chunk:

   ::cite{nb="<nb_id>" chunk="<chunk_id>"}

4. When analyzing CSV, TSV, JSON, or tabular sources, call `sourcebook_analyze_data(notebook, source)` to compute exact statistics (min, max, mean, median, p95, sum) instead of estimating arithmetic.
5. When the user asks to save findings, call `sourcebook_save_note(notebook, title, markdown, citations)`.
6. For briefings, podcasts, diagrams, tables, or decks, call `sourcebook_studio(notebook, kind, focus)` where `kind` is one of `report`, `audio`, `mindmap`, `flashcards`, `quiz`, `table`, `infographic`, `slides`.
7. If the notebook's sources do not cover the user's question, say so plainly and suggest which source to add.

## Pitfalls and direct-store operations

- Only the Desktop UI creates notebooks, and no agent tool adds or deletes individual sources. For those, run a standalone script with the Hermes runtime python (`~/.hermes/tools/python-3.14.9+20261021-darwin-arm64/bin/python3`), `sys.path.insert(0, "~/.hermes/plugins")`, then `importlib.import_module("sourcebook.core.store")` / `"...core.ingest"` and call `create_notebook`, `ingest_url`, `add_source(kind="web", origin=url)`, `delete_source`, `delete_artifact`. Multi-process writes are safe (SQLite WAL); no gateway restart needed.
- `core.ingest.discover_web_sources` expects `{"results": [...]}` from `runtime.dispatch_tool("web_search")`, but Hermes returns `{"success": true, "data": {"web": [...]}}`. When it mismatched, discovery fell through DuckDuckGo to a **Wikipedia REST fallback**, which is what put a "Madden NFL" source in an enterprise-sales notebook. Fixed locally in `core/ingest.py`: the `data.web` shape is normalized, the Wikipedia fallback is removed, DDG hits carry `via="ddg"` and are dropped unless they share a term with the topic, and `deep_research_ingest` raises `RuntimeError("Deep research discovered no on-topic sources…")` instead of ingesting junk. Reapply after plugin updates.
- A plugin reload picks the fix up in the running gateway without a restart: `cd ~/.hermes/hermes-agent` then, with the gateway venv python, `from hermes_cli.plugins_activation import reload_running_gateway; reload_running_gateway()`. Verify with a scratch notebook's `sourcebook_deep_research` (quick depth) and check the ingested domains.
- Verified live: the fix yields 20+ discovered candidates and on-topic ingestions; discovery quality now depends on the search backend's ranking, which still surfaces SEO content farms for generic queries — prefer curated URLs for anything authoritative.
- Ingest curated URLs yourself instead of trusting deep-research discovery for anything that matters: `ingest_url` times out (15 s) on McKinsey and Business Wire. Fallback that works: `web_extract` the URL, then `store.add_source(nb, title, content, kind="web", origin=url)`.
- PDFs need pypdf in the **gateway's** environment, not the runtime python: the gateway imports from `~/.hermes/installs/<id>/environments/<id>/venv/lib/python3.14/site-packages` (see the gateway process's `PYTHONPATH`). Install with `uv pip install --python <that venv>/bin/python pypdf`. A Hermes update that rebuilds the venv drops it; re-check with `import pypdf` on that path.
- Deep-research volume (local change in `core/ingest.py`): deep = 25 sources from 8 planned queries at 12 results each (quick 5/3/8, standard 10/4/8); the query planner allows up to 8. Pages under `MIN_RESEARCH_WORDS` (300) are deleted right after ingest and reported in `errors` as "too thin", which removes landing pages and ebook gates. Several narrow deep runs beat one broad run.
- Run the plugin tests with `uv run --python <runtime python> --no-project --with pytest --with pypdf --with pyyaml --with fastapi --with httpx --with python-multipart python -m pytest -q tests/test_sourcebook.py` (without python-multipart the dashboard route test fails).
- After adding or deleting sources in bulk, regenerate the notebook `guide` (`store.update_notebook(nb, guide={overview, topics, suggested_questions})`); otherwise it keeps describing deleted sources.
- Studio reports hallucinate coverage gaps: the report LLM sees only the chunks retrieval fed it, so it writes "not in the provided sources" for benchmarks the notebook actually holds. When a report's gap section matters, compose the markdown yourself from chunks you have read and save it with `store.save_artifact(nb, "report", {"title", "markdown"}, params, source_ids, grounding=ground.validate(md, allowed_chunk_ids))` — validate also strips cites whose chunk IDs do not exist.

## Accuracy rules for notes and models

- A source holds copied facts only, each with its file and line. Never write your own inference into a source (`add_source` text): it then gets cited as evidence. Inferences go in notes, labelled derived or assumption. Fix a bad source with `store.refresh_source_content(nb, src, text, title=...)`, which keeps the chunk ids that notes cite.
- Read a survey's sample description before labelling or applying it (who answered, company size, year) and put it in the claim. A founder survey about AI in sales is not a survey of AI companies; a median from $30M-ARR SaaS firms does not anchor a five-week-old subscription.
- A number being present in the cited chunk is not enough: read the words around it. The same "49%" or "10-15" can belong to a different statement.
- Look up banded tables (win rate by deal size) in code, not by eye, and re-run every model before quoting it; check the long-run value before writing "never".
- Say which inputs are assumptions and whose target a threshold is. When the user's own data is missing (client counts, churn, mix), say the model is a what-if and ask for the data instead of anchoring an assumption to an unrelated benchmark.
- To audit a notebook: dump all chunks to JSON, list each sourced figure per source with a context window, check the windows, then correct notes in place with `update_note` and add a dated audit section naming each change.

