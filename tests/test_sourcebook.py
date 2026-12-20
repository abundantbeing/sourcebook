"""Integration tests for SourceBook (store, hybrid search, contradictions, ingest, Claim Ledger, Audio Overview, Studio, analytics, universal model routing, FastAPI, agent register)."""

from __future__ import annotations

import importlib.util
import io
import json
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[1]


def _load_sourcebook_pkg():
    pkg_name = "_sourcebook_repo_test_pkg"
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]
    spec = importlib.util.spec_from_file_location(
        pkg_name, REPO_ROOT / "__init__.py", submodule_search_locations=[str(REPO_ROOT)]
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    mod.__package__ = pkg_name
    mod.__path__ = [str(REPO_ROOT)]  # type: ignore[attr-defined]
    sys.modules[pkg_name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def isolated_data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    data_dir = tmp_path / "sourcebook_data"
    data_dir.mkdir()
    monkeypatch.setenv("SOURCEBOOK_DATA_DIR", str(data_dir))
    return data_dir


def test_notebook_source_note_crud_and_promote(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    store = sourcebook.store

    nb = store.create_notebook("Systems Study", icon="book-open")
    assert nb["id"].startswith("nb_")
    assert nb["icon"] == "book-open"

    src = store.add_source(
        nb["id"],
        "Consensus Notes",
        "# Raft\n\nRaft decomposes consensus into leader election, log replication, and safety guarantees.\n\n## Snapshots\n\nLog compaction prevents unbounded disk growth by snapshotting committed state.",
        kind="markdown",
    )
    assert src["chunk_count"] >= 1
    assert store.get_notebook(nb["id"])["source_count"] == 1

    note = store.create_note(nb["id"], "Safety Summary", "Leader completeness requires every committed entry to appear in future leaders.")
    assert len(store.list_notes(nb["id"])) == 1
    promoted = store.promote_note_to_source(nb["id"], note["id"])
    assert promoted["kind"] == "note"
    assert store.get_notebook(nb["id"])["source_count"] == 2

    assert store.delete_note(nb["id"], note["id"]) is True
    assert store.delete_notebook(nb["id"]) is True


def test_path_traversal_rejected(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    with pytest.raises(ValueError):
        sourcebook.store.get_notebook("../escape")
    with pytest.raises(ValueError):
        sourcebook.store.nb_dir("nb_../../etc")


@pytest.mark.parametrize(
    "query",
    [
        "AND OR NOT NEAR",
        "Compare C++ AND NOT Java (v2.0): why?",
        '"""unclosed quote AND -dash:colon*star^caret',
        "???",
        "",
        "latency:18ms + throughput",
    ],
)
def test_fts5_handles_reserved_keywords_and_punctuation(isolated_data_dir: Path, query: str) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("FTS Safety")
    sourcebook.store.add_source(
        nb["id"],
        "Benchmarks",
        "Latency dropped to 18ms at p99 while throughput doubled across C++ and Java workers.",
        kind="text",
    )
    hits = sourcebook.store.search(nb["id"], query, k=5)
    assert isinstance(hits, list)


def test_hybrid_semantic_search_matches_paraphrases_and_synonyms(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Hybrid Search")
    s1 = sourcebook.store.add_source(
        nb["id"],
        "Q3 Finance",
        "# Q3 Bookings\n\nEnterprise bookings contracted sharply due to seasonal churn in Europe.",
        kind="markdown",
    )
    sourcebook.store.add_source(
        nb["id"],
        "Gardening",
        "# Tomatoes\n\nHeirloom tomatoes prefer full sun and well-drained compost soil.",
        kind="markdown",
    )
    # Conceptual query with zero exact keyword match ("revenue" -> "bookings", "dropped" -> "contracted")
    hits = sourcebook.store.search(nb["id"], "Why did revenue drop?", k=2)
    assert hits
    assert hits[0]["source_id"] == s1["id"]


def test_cross_source_contradictions_and_consensus(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Contradictions")
    sourcebook.store.add_source(
        nb["id"],
        "Report 2024",
        "Query latency is 18 ms under load in 2024. The engine supports streaming.",
        kind="text",
    )
    sourcebook.store.add_source(
        nb["id"],
        "Audit 2026",
        "Query latency is 42 ms under load in 2026. The engine does not support streaming.",
        kind="text",
    )
    contra = sourcebook.store.find_contradictions(nb["id"])
    assert contra["total_claims"] >= 2
    assert any(c["kind"] == "numeric" for c in contra["conflicts"])


def test_semantic_claim_ledger_flags_numeric_hallucination(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    chunks_by_id = {
        "s_abc123:0": {
            "id": "s_abc123:0",
            "source_id": "s_abc123",
            "text": "Enterprise bookings contracted by 14% after the pricing migration.",
        }
    }
    titles = {"s_abc123": "Q3 Memo"}
    # Paraphrased claim with accurate number -> supported
    good = sourcebook.ground.verify_claims(
        "Enterprise revenue declined by 14% following the pricing migration [[c:s_abc123:0]].",
        chunks_by_id,
        titles,
    )
    assert good and good[0]["verdict"] == "supported"
    assert good[0]["numeric_mismatch"] is False

    # Claim with fabricated number -> flagged as partial + numeric_mismatch
    bad = sourcebook.ground.verify_claims(
        "Enterprise revenue declined by 88% following the pricing migration [[c:s_abc123:0]].",
        chunks_by_id,
        titles,
    )
    assert bad and bad[0]["verdict"] == "partial"
    assert bad[0]["numeric_mismatch"] is True


def test_local_folder_sync_refresh_and_staleness(isolated_data_dir: Path, tmp_path: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Sync Vault")
    vault = tmp_path / "vault"
    vault.mkdir()
    doc = vault / "spec.md"
    doc.write_text("# Spec\n\nInitial cache limit is 256 MB.", encoding="utf-8")

    synced = sourcebook.ingest.ingest_local_path(nb["id"], str(vault))
    assert len(synced["added"]) == 1
    src = synced["added"][0]

    note = sourcebook.store.create_note(nb["id"], "Cache Note", "Cache is 256 MB.", citations=[f"{src['id']}:0"])
    art = sourcebook.make(nb["id"], "report", {"focus": "Cache", "extractive": True})
    assert sourcebook.store.list_notes(nb["id"])[0]["stale"] is False
    assert sourcebook.store.list_artifacts(nb["id"])[0]["stale"] is False

    # Mutate file on disk and refresh in place -> Living Note and Artifact become stale!
    doc.write_text("# Spec\n\nUpdated cache limit is 512 MB.", encoding="utf-8")
    refreshed = sourcebook.ingest.refresh_source(nb["id"], src["id"])
    assert refreshed["changed"] is True
    assert sourcebook.store.list_notes(nb["id"])[0]["stale"] is True
    assert sourcebook.store.list_artifacts(nb["id"])[0]["stale"] is True

    # Resyncing note hashes clears stale flag
    sourcebook.store.update_note(nb["id"], note["id"], resync_hashes=True)
    assert sourcebook.store.list_notes(nb["id"])[0]["stale"] is False


def test_docx_csv_json_html_youtube_id_and_analytics(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Formats")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "word/document.xml",
            '<?xml version="1.0"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Review</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>Revenue grew 42% year over year with 98.4% uptime.</w:t></w:r></w:p></w:body></w:document>',
        )
    docx_src = sourcebook.ingest.ingest_bytes(nb["id"], "report.docx", buf.getvalue())
    assert docx_src["kind"] == "docx"

    csv_src = sourcebook.ingest.ingest_bytes(nb["id"], "metrics.csv", b"region,latency_ms,uptime\nus-east,14,99.95\neu-west,21,99.91\nap-south,28,99.88\n")
    assert csv_src["kind"] == "csv"

    prof = sourcebook.analytics.analyze_source(nb["id"], csv_src["id"])
    assert prof["row_count"] == 3
    assert "latency_ms" in prof["numeric_columns"]
    assert prof["chart"] and len(prof["chart"]["series"]) == 3

    json_src = sourcebook.ingest.ingest_bytes(nb["id"], "nodes.json", json.dumps([{"node": "alpha", "rps": 4200}]).encode())
    assert json_src["kind"] == "json"

    title, md = sourcebook.ingest.extract_html_to_markdown("<html><head><title>Doc</title></head><body><h1>Intro</h1><p>Grounded text.</p><script>bad()</script></body></html>")
    assert title == "Doc"
    assert "Grounded text." in md
    assert "bad()" not in md

    assert sourcebook.ingest.extract_youtube_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ") == "dQw4w9WgXcQ"
    assert sourcebook.ingest.extract_youtube_id("https://youtu.be/dQw4w9WgXcQ?t=42") == "dQw4w9WgXcQ"


def test_universal_any_model_json_fallback_and_trust_gating(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    runtime = sourcebook.runtime

    # Simulate a provider (e.g. Claude / Ollama) that rejects json_schema & json_mode and returns fenced JSON via plain complete()
    class PlainTextOnlyLlm:
        def complete_structured(self, **kw: Any) -> Any:
            raise RuntimeError("json_schema response_format unsupported on this provider")

        def complete(self, **kw: Any) -> Any:
            return SimpleNamespace(
                text='Here is your result:\n```json\n{"overview": "Works on every model.", "suggested_questions": ["What next?"]}\n```',
                provider="ollama",
                model="qwen3:32b",
            )

    fake_ctx = SimpleNamespace(llm=PlainTextOnlyLlm())
    parsed, meta = runtime.complete_json(
        instructions="Summarize",
        input_blocks=[{"type": "text", "text": "hello"}],
        json_schema={"type": "object", "properties": {"overview": {"type": "string"}}},
        schema_name="test.schema",
        purpose="test",
        ctx=fake_ctx,
    )
    assert parsed["overview"] == "Works on every model."
    assert meta["provider"] == "ollama"
    assert meta["model"] == "qwen3:32b"


def test_claim_ledger_and_extractive_chat(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Claim Ledger Test")
    src = sourcebook.store.add_source(
        nb["id"],
        "Storage Spec",
        "# WAL Mode\n\nSQLite WAL mode allows concurrent readers while a single writer appends pages to the write-ahead log.\n\nFTS5 tokenizes chunks with Porter stemming for fast BM25 ranking.",
        kind="markdown",
    )
    res = sourcebook.ask(nb["id"], "How does SQLite WAL mode handle concurrency?", extractive=True)
    assert res["citations"]
    assert res["grounding"]["mode"] == "extractive"
    assert res["claims"]
    assert any(c["verdict"] == "supported" for c in res["claims"])

    saved_claims = sourcebook.store.list_verified_claims(nb["id"])
    assert len(saved_claims) == len(res["claims"])
    assert src["id"] in res["source_ids"]


def test_extractive_studio_all_eight_kinds_audio_followup_and_exports(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Studio Deck")
    sourcebook.store.add_source(
        nb["id"],
        "Engine Notes",
        "# Architecture\n\nHermes Desktop loads plugins inside an explicit SDK surface with zero app markup patching.\n\n## Latency\n\nLocal FTS5 queries finish in 6ms on 400 indexed chunks and support 99.2% recall on exact phrase lookups.",
        kind="markdown",
    )
    for kind in ("report", "audio", "mindmap", "flashcards", "quiz", "table", "infographic", "slides"):
        art = sourcebook.make(nb["id"], kind, {"focus": "Hermes plugin architecture", "extractive": True, "skip_audio": True})
        assert art["kind"] == kind
        assert art["spec"]
        fname, mtype, body = sourcebook.studio.export_artifact(art, "md")
        assert fname and mtype and body

    arts = {a["kind"]: sourcebook.store.get_artifact(nb["id"], a["id"]) for a in sourcebook.store.list_artifacts(nb["id"])}
    assert sourcebook.studio.export_artifact(arts["table"], "csv")[0].endswith(".csv")
    assert sourcebook.studio.export_artifact(arts["flashcards"], "anki")[0].endswith(".tsv")
    assert sourcebook.studio.export_artifact(arts["mindmap"], "opml")[0].endswith(".opml")
    assert sourcebook.studio.export_artifact(arts["slides"], "html")[0].endswith(".deck.html")

    # Verify interactive Audio Overview "Join the Podcast" follow-up appends Listener + 2-host reply turns cleanly
    before_turns = len(arts["audio"]["spec"]["turns"])
    fu = sourcebook.audio_followup(nb["id"], arts["audio"]["id"], "What is the FTS5 latency?")
    assert len(fu["artifact"]["spec"]["turns"]) == before_turns + 3
    speakers = [t["speaker"] for t in fu["artifact"]["spec"]["turns"][-3:]]
    assert speakers == ["Listener", "Alex", "Maya"]


def test_register_matches_plugin_yaml_and_pre_llm_call(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    manifest = yaml.safe_load((REPO_ROOT / "plugin.yaml").read_text(encoding="utf-8"))
    assert manifest["version"] == "0.1.2"

    class FakeCtx:
        def __init__(self) -> None:
            self.tools: list[str] = []
            self.hooks: dict[str, Any] = {}
            self.commands: dict[str, Any] = {}
            self.aux_tasks: list[str] = []
            self.rpcs: list[str] = []
            self.skills: list[tuple[str, Path]] = []

        def register_auxiliary_task(self, name: str, **kw: Any) -> None:
            self.aux_tasks.append(name)

        def register_tool(self, name: str, **kw: Any) -> None:
            self.tools.append(name)

        def register_hook(self, event: str, fn: Any) -> None:
            self.hooks[event] = fn

        def register_command(self, name: str, fn: Any, **kw: Any) -> None:
            self.commands[name] = fn

        def register_rpc(self, name: str, fn: Any) -> None:
            self.rpcs.append(name)

        def register_skill(self, name: str, path: Path) -> None:
            self.skills.append((name, path))

    ctx = FakeCtx()
    sourcebook.register(ctx)

    assert sorted(ctx.tools) == sorted(manifest["provides_tools"])
    assert sorted(ctx.hooks.keys()) == sorted(manifest["provides_hooks"])
    assert "sourcebook" in ctx.commands
    assert "sourcebook_chat" in ctx.aux_tasks
    assert "sourcebook_audio" in ctx.aux_tasks
    skill_names = {name for name, _ in ctx.skills}
    assert {"research-notebook", "slide-deck-craft"}.issubset(skill_names)
    for _, spath in ctx.skills:
        assert spath.name == "SKILL.md" and spath.is_file()

    nb = sourcebook.store.create_notebook("Bound Session")
    sourcebook.store.add_source(nb["id"], "Notes", "Quantum error correction uses surface codes with logical error rates below 1%.", kind="text")
    assert ctx.hooks["pre_llm_call"](session_id="sess_unbound", user_message="surface codes") is None
    sourcebook.store.bind_session("sess_bound", nb["id"])
    injected = ctx.hooks["pre_llm_call"](session_id="sess_bound", user_message="surface codes")
    assert injected is not None and "surface codes" in injected["context"]

    # Slash command model pin
    msg = ctx.commands["sourcebook"](f"model {nb['id']} ollama/qwen3:32b")
    assert "qwen3:32b" in msg
    assert sourcebook.store.get_notebook(nb["id"])["model"] == "qwen3:32b"


def test_dashboard_plugin_api_routes(isolated_data_dir: Path) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    spec = importlib.util.spec_from_file_location("sourcebook_api_test_mod", REPO_ROOT / "dashboard" / "plugin_api.py")
    assert spec and spec.loader
    api_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api_mod)

    app = FastAPI()
    app.include_router(api_mod.router, prefix="/api/plugins/sourcebook")
    client = TestClient(app)

    ping = client.get("/api/plugins/sourcebook/ping").json()
    assert ping["ok"] is True
    assert ping["version"] == "0.1.2"
    assert "active" in client.get("/api/plugins/sourcebook/models").json()

    nb = client.post("/api/plugins/sourcebook/notebooks", json={"title": "API Test"}).json()

    up = client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/sources/upload",
        files={"file": ("notes.csv", b"region,latency_ms\nus-east,18\neu-west,42\n", "text/csv")},
    )
    assert up.status_code == 200
    src_id = up.json()["id"]

    prof = client.post(f"/api/plugins/sourcebook/notebooks/{nb['id']}/sources/{src_id}/analyze").json()
    assert prof["row_count"] == 2

    contra = client.get(f"/api/plugins/sourcebook/notebooks/{nb['id']}/contradictions").json()
    assert "conflicts" in contra

    ask_job = client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/ask",
        json={"text": "What is the us-east latency?", "extractive": True},
    ).json()["job"]
    for _ in range(40):
        st = client.get(f"/api/plugins/sourcebook/jobs/{ask_job}").json()
        if st["status"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert st["status"] == "done"

    claims = client.get(f"/api/plugins/sourcebook/notebooks/{nb['id']}/claims").json()
    assert len(claims) >= 1
    cov = client.get(f"/api/plugins/sourcebook/notebooks/{nb['id']}/coverage").json()
    assert cov["touched_chunks"] >= 1


def test_slide_deck_outline_revise_rename_and_pptx_pdf_exports(isolated_data_dir: Path) -> None:
    import base64
    import io
    import zipfile

    import sourcebook

    nb = sourcebook.store.create_notebook("Pitch Deck Verification")
    s1 = sourcebook.store.add_source(
        nb["id"],
        "Benchmarks.md",
        "# Storage Benchmarks\n\nWAL checkpointing reduced crash replay time by 84% under concurrent load.\n\nQuery latency dropped from 42 ms to 6 ms across 10,000 indexed chunks.\n",
        kind="markdown",
    )
    s2 = sourcebook.store.add_source(
        nb["id"],
        "Architecture.md",
        "# Core Architecture\n\nSourceBook runs locally on SQLite WAL with FTS5 BM25 and hybrid semantic retrieval.\n\nPhase 1 ingests documents. Phase 2 verifies claims. Phase 3 synthesizes 8 Studio formats.\n",
        kind="markdown",
    )

    # 1. Draft outline with subset source selection
    out_res = sourcebook.outline_slides(
        nb["id"],
        {"deck_format": "presenter", "deck_purpose": "pitch", "count": 6, "instructions": "Investor pitch deck"},
        source_ids=[s1["id"], s2["id"]],
    )
    outline_slides = out_res["outline"]["slides"]
    assert len(outline_slides) >= 3
    outline_slides[0]["title"] = "Custom Edited Cover Headline"

    # 2. Generate deck from approved outline + simulate a cached ImageGen PNG on slide 1
    png_1x1 = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )
    art = sourcebook.make(
        nb["id"],
        "slides",
        {
            "deck_format": "detailed",
            "deck_purpose": "pitch",
            "theme": "keynote",
            "approved_outline": outline_slides,
            "include_images": False,
        },
        source_ids=[s1["id"], s2["id"]],
    )
    assert art["spec"]["slides"][0]["title"] == "Custom Edited Cover Headline"

    # Attach a test generated PNG to verify full-bleed & hybrid media embedding inside PPTX + PDF
    spec_with_img = dict(art["spec"])
    spec_with_img["slides"][0]["image_file"] = "slide_01.png"
    spec_with_img["slides"][0]["image_mode"] = "full_slide"
    art = sourcebook.store.update_artifact(
        nb["id"],
        art["id"],
        title="Synapse Pitch Master",
        spec=spec_with_img,
        media_files={"slide_01.png": png_1x1},
    )
    assert art["title"] == "Synapse Pitch Master"
    assert sourcebook.store.get_artifact_media_path(nb["id"], art["id"], "slide_01.png") is not None

    # 3. Export native PowerPoint (.pptx) and inspect valid OOXML structure, embedded media & speaker notes
    media_dir = sourcebook.store.get_artifact_media_dir(nb["id"], art["id"])
    pptx_name, pptx_mime, pptx_bytes = sourcebook.studio.export_artifact_binary(art, "pptx", media_dir=media_dir, theme="keynote")
    assert pptx_name.endswith(".pptx")
    assert "presentationml" in pptx_mime
    with zipfile.ZipFile(io.BytesIO(pptx_bytes)) as zf:
        names = set(zf.namelist())
        assert "ppt/presentation.xml" in names
        assert "ppt/slides/slide1.xml" in names
        assert "ppt/media/image1.png" in names
        assert "ppt/notesSlides/notesSlide1.xml" in names
        s1_xml = zf.read("ppt/slides/slide1.xml").decode("utf-8")
        assert "<p:pic>" in s1_xml

    # 4. Export native 16:9 PDF (.pdf)
    pdf_name, pdf_mime, pdf_bytes = sourcebook.studio.export_artifact_binary(art, "pdf", media_dir=media_dir, theme="keynote")
    assert pdf_name.endswith(".pdf")
    assert pdf_mime == "application/pdf"
    assert pdf_bytes.startswith(b"%PDF-")
    assert len(pdf_bytes) > 800

    # 5. Revise deck in place
    revised = sourcebook.revise_artifact(nb["id"], art["id"], "Make it concise for executives", {"deck_format": "presenter"})
    assert revised["id"] == art["id"]
    assert revised["params"]["revision_prompt"] == "Make it concise for executives"
    assert len(revised["spec"]["slides"]) >= 3


def test_per_slide_inline_edit_and_single_slide_regenerate_visual(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import base64
    import sourcebook

    nb = sourcebook.store.create_notebook("Single Slide Studio")
    sourcebook.store.add_source(
        nb["id"],
        "Overview.md",
        "# Hybrid Architecture\n\nLocal SQLite WAL delivers 6 ms median latency across 10k indexed chunks.\n",
        kind="markdown",
    )
    art = sourcebook.make(nb["id"], "slides", {"count": 4, "include_images": False})
    orig_count = len(art["spec"]["slides"])

    # 1. Inline edit slide 0 title, bullets, notes
    res_edit = sourcebook.update_slide(
        nb["id"],
        art["id"],
        0,
        {"title": "Edited Inline Headline", "bullets": ["Point A", "Point B"], "notes": "Updated presenter cue"},
    )
    assert res_edit["artifact"]["spec"]["slides"][0]["title"] == "Edited Inline Headline"
    assert res_edit["artifact"]["spec"]["slides"][0]["bullets"] == ["Point A", "Point B"]

    # 2. Add, move, and delete a slide cleanly
    res_add = sourcebook.update_slide(nb["id"], art["id"], 0, {"action": "add", "title": "Inserted Evidence Slide"})
    assert len(res_add["artifact"]["spec"]["slides"]) == orig_count + 1
    assert res_add["active_index"] == 1

    res_move = sourcebook.update_slide(nb["id"], art["id"], 1, {"action": "move", "delta": 1})
    assert res_move["active_index"] == 2
    assert res_move["artifact"]["spec"]["slides"][2]["title"] == "Inserted Evidence Slide"

    res_del = sourcebook.update_slide(nb["id"], art["id"], 2, {"action": "delete"})
    assert len(res_del["artifact"]["spec"]["slides"]) == orig_count

    # 3. Single-slide visual regeneration via mocked Hermes ImageGen provider (leaves sibling slides untouched!)
    png_1x1 = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )
    monkeypatch.setattr(
        sourcebook.runtime,
        "probe_capabilities",
        lambda ctx=None: {"image_generate": True, "image_gen_provider": "OpenAI (Codex auth)", "image_gen_model": "gpt-image-2-high"},
    )
    monkeypatch.setattr(sourcebook.runtime, "generate_image", lambda prompt, aspect="landscape", **kw: "data:image/png;base64,fake")
    monkeypatch.setattr(sourcebook.runtime, "fetch_image_bytes", lambda ref: (png_1x1, "png"))

    regen = sourcebook.regenerate_slide_visual(
        nb["id"],
        art["id"],
        1,
        prompt="Swiss horology optical glass cutaway prism on matte obsidian",
        image_mode="full_slide",
    )
    updated_slides = regen["artifact"]["spec"]["slides"]
    assert updated_slides[1]["image_file"].startswith("slide_02_r")
    assert updated_slides[1]["layout"] == "image-full"
    assert not updated_slides[0].get("image_file")
    assert sourcebook.store.get_artifact_media_path(nb["id"], art["id"], updated_slides[1]["image_file"]) is not None


def test_spoken_podcast_interrupt_followup_audio(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import sourcebook

    nb = sourcebook.store.create_notebook("Podcast Interrupt")
    sourcebook.store.add_source(
        nb["id"],
        "Consensus.md",
        "# Raft Consensus\n\nRaft guarantees leader election safety through randomized 150 ms election timeouts.\n",
        kind="markdown",
    )
    art = sourcebook.make(nb["id"], "audio", {"count": 4, "skip_audio": True})
    fake_mp3 = b"ID3" + (b"\x00" * 1024)
    monkeypatch.setattr(sourcebook.audio, "synthesize_dialogue_with_engine", lambda turns, **kw: (fake_mp3, "edge_tts"))

    res = sourcebook.audio_followup(nb["id"], art["id"], "How does Raft avoid split votes?", current_turn_idx=1)
    assert res["tts_engine"] == "edge_tts"
    assert res["audio_file"].startswith("followup_") and res["audio_file"].endswith(".mp3")
    assert len(res["audio_b64"]) > 100
    assert any(t["speaker"] == "Listener" for t in res["added_turns"])
    assert any(t["speaker"] == "Alex" for t in res["added_turns"])
    assert any(t["speaker"] == "Maya" for t in res["added_turns"])
    assert sourcebook.store.get_artifact_media_path(nb["id"], art["id"], res["audio_file"]) is not None


def test_deep_research_skips_thin_pages(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import types
    import sourcebook

    fake_tools = types.ModuleType("tools")
    fake_safety = types.ModuleType("tools.url_safety")
    fake_safety.is_safe_url = lambda u: str(u).startswith("https://")
    monkeypatch.setitem(sys.modules, "tools", fake_tools)
    monkeypatch.setitem(sys.modules, "tools.url_safety", fake_safety)

    nb = sourcebook.store.create_notebook("Thin Page Lab")
    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {"title": "Landing page", "url": "https://example.org/landing", "domain": "example.org", "snippet": "Book a demo"},
            {"title": "Full study", "url": "https://docs.example.net/study", "domain": "docs.example.net", "snippet": "Results"},
        ],
    )
    bodies = {
        "https://example.org/landing": "# Landing\n\nBook a demo today.\n",
        "https://docs.example.net/study": "# Study\n\n" + "Hybrid retrieval improves recall by 31% on local corpora. " * 40,
    }
    monkeypatch.setattr(sourcebook.ingest, "extract_url", lambda url, ctx=None: (url, bodies[url], {}))

    res_skim = sourcebook.ingest.deep_research_ingest(nb["id"], "hybrid retrieval recall", depth="quick")
    assert [i["url"] for i in res_skim["ingested"]] == ["https://docs.example.net/study"]
    assert "https://example.org/landing" in res_skim["skipped"]
    assert len(sourcebook.store.list_sources(nb["id"])) == 1

    existing_short = sourcebook.store.add_source(nb["id"], "Saved Short Note", "# Landing\n\nBook a demo today.\n", kind="text")
    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {"title": "Mirror Landing", "url": "https://mirror.example.org/landing", "domain": "mirror.example.org", "snippet": "Book a demo"},
        ],
    )
    bodies["https://mirror.example.org/landing"] = "# Landing\n\nBook a demo today.\n"
    res_dup = sourcebook.ingest.deep_research_ingest(nb["id"], "demo", depth="quick")
    assert "https://mirror.example.org/landing" in res_dup["skipped"]
    assert any(s["id"] == existing_short["id"] for s in sourcebook.store.list_sources(nb["id"]))


def test_deep_research_keeps_long_cjk_pages(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import types
    import sourcebook

    fake_safety = types.ModuleType("tools.url_safety")
    fake_safety.is_safe_url = lambda u: str(u).startswith("https://")
    monkeypatch.setitem(sys.modules, "tools", types.ModuleType("tools"))
    monkeypatch.setitem(sys.modules, "tools.url_safety", fake_safety)

    nb = sourcebook.store.create_notebook("CJK Lab")
    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {"title": "検索 入門", "url": "https://example.jp/article", "domain": "example.jp", "snippet": "検索"},
        ],
    )
    body = "# 検索入門\n\n" + "検索システムは文書を索引化して関連する結果を高速に返します。" * 100
    monkeypatch.setattr(sourcebook.ingest, "extract_url", lambda url, ctx=None: (url, body, {}))
    res = sourcebook.ingest.deep_research_ingest(nb["id"], "検索", depth="quick")
    assert [i["url"] for i in res["ingested"]] == ["https://example.jp/article"]
    assert len(sourcebook.store.list_sources(nb["id"])) == 1


def test_topic_overlap_normalizes_plurals() -> None:
    import sourcebook

    terms = sourcebook.ingest._extract_topic_terms("databases")
    assert sourcebook.ingest._term_overlap_ok(
        terms,
        {"title": "Database internals", "snippet": "A guide to relational database engines", "url": "https://example.org/database-internals"},
    )
    assert sourcebook.ingest._term_overlap_ok(
        sourcebook.ingest._extract_topic_terms("database"),
        {"title": "Databases explained", "snippet": "", "url": "https://example.org/x"},
    )
    assert not sourcebook.ingest._term_overlap_ok(
        terms,
        {"title": "History of Madden NFL", "snippet": "", "url": "https://example.org/nfl"},
    )


def test_deep_research_parses_data_web_and_filters_offtopic(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import types
    import sourcebook

    fake_tools = types.ModuleType("tools")
    fake_safety = types.ModuleType("tools.url_safety")
    fake_safety.is_safe_url = lambda u: str(u).startswith("https://")
    monkeypatch.setitem(sys.modules, "tools", fake_tools)
    monkeypatch.setitem(sys.modules, "tools.url_safety", fake_safety)

    monkeypatch.setattr(
        sourcebook.runtime,
        "dispatch_tool",
        lambda name, args, ctx=None: json.dumps({
            "success": True,
            "data": {
                "web": [
                    {
                        "title": "Enterprise Sales Forecasting Guide",
                        "url": "https://example.org/sales-forecasting",
                        "description": "Quarterly quota attainment benchmarks.",
                    }
                ]
            },
        }),
    )
    parsed_hits = sourcebook.ingest.discover_web_sources("enterprise sales forecasting", limit=5)
    assert len(parsed_hits) == 1
    assert parsed_hits[0]["url"] == "https://example.org/sales-forecasting"

    nb = sourcebook.store.create_notebook("Discovery Relevance")
    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {
                "title": "Madden NFL Roster Ratings",
                "url": "https://example.org/madden-nfl",
                "domain": "example.org",
                "snippet": "Football simulation stats",
                "via": "ddg",
            },
            {
                "title": "Enterprise Sales Pipeline Benchmarks",
                "url": "https://docs.example.net/pipeline",
                "domain": "docs.example.net",
                "snippet": "B2B conversion stages",
                "via": "ddg",
            },
        ],
    )
    monkeypatch.setattr(
        sourcebook.ingest,
        "extract_url",
        lambda url, ctx=None: (url, "# Pipeline\n\n" + "Enterprise sales conversion rates improve with structured stages. " * 45, {}),
    )
    res = sourcebook.ingest.deep_research_ingest(nb["id"], "enterprise sales pipeline", depth="quick")
    assert res["dropped_offtopic"] >= 1
    assert [i["url"] for i in res["ingested"]] == ["https://docs.example.net/pipeline"]

    stop_terms = sourcebook.ingest._extract_topic_terms("impact of automation on enterprise sales")
    assert "of" not in stop_terms and "on" not in stop_terms
    assert not sourcebook.ingest._term_overlap_ok(
        stop_terms,
        {"title": "History of Madden NFL", "snippet": "Sports franchise on consoles", "url": "https://example.org/nfl"},
    )

    question_terms = sourcebook.ingest._extract_topic_terms("Does quantum error correction scale?")
    assert "doe" not in question_terms
    assert not sourcebook.ingest._term_overlap_ok(
        question_terms,
        {"title": "Does Madden NFL run on consoles?", "snippet": "Football only", "url": "https://example.org/nfl"},
    )

    go_terms = sourcebook.ingest._extract_topic_terms("Go vs Rust")
    assert "go" in go_terms and "rust" in go_terms and "vs" not in go_terms
    assert sourcebook.ingest._term_overlap_ok(
        go_terms,
        {"title": "The Go Programming Language", "snippet": "Documentation", "url": "https://go.dev/doc/"},
    )

    cjk_terms = sourcebook.ingest._extract_topic_terms("茶")
    assert sourcebook.ingest._term_overlap_ok(
        cjk_terms,
        {"title": "中国茶文化", "snippet": "日本茶の歴史と効能", "url": "https://example.org/cha"},
    )
    assert not sourcebook.ingest._term_overlap_ok(
        cjk_terms,
        {"title": "中国文化", "snippet": "日本の歴史", "url": "https://example.org/x"},
    )

    seen_schemas: list[dict[str, Any]] = []
    monkeypatch.setattr(sourcebook.runtime, "llm_available", lambda ctx=None: True)
    monkeypatch.setattr(
        sourcebook.runtime,
        "complete_json",
        lambda **kw: (seen_schemas.append(kw["json_schema"]) or {"queries": [f"q{i}" for i in range(8)]}, {}),
    )
    planned_8 = sourcebook.ingest.plan_research_queries("enterprise automation", num_queries=8)
    assert len(planned_8) == 8
    assert seen_schemas and seen_schemas[0]["properties"]["queries"]["maxItems"] == 8

    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {
                "title": "Unrelated Sports Blog",
                "url": "https://example.org/sports",
                "domain": "example.org",
                "snippet": "Basketball scores",
                "via": "ddg",
            }
        ],
    )
    with pytest.raises(RuntimeError, match="Deep research discovered no on-topic sources"):
        sourcebook.ingest.deep_research_ingest(nb["id"], "quantum error correction", depth="quick")


def test_deep_research_auto_ingest_and_briefing(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import types
    import sourcebook

    fake_tools = types.ModuleType("tools")
    fake_safety = types.ModuleType("tools.url_safety")
    fake_safety.is_safe_url = lambda u: str(u).startswith("https://")
    monkeypatch.setitem(sys.modules, "tools", fake_tools)
    monkeypatch.setitem(sys.modules, "tools.url_safety", fake_safety)

    nb = sourcebook.store.create_notebook("Deep Research Lab")
    monkeypatch.setattr(
        sourcebook.ingest,
        "discover_web_sources",
        lambda q, limit=8, ctx=None: [
            {"title": f"Primary Study on {q[:20]}", "url": "https://example.org/study-a", "domain": "example.org", "snippet": "Benchmark results"},
            {"title": "Architecture Paper", "url": "https://docs.example.net/arch", "domain": "docs.example.net", "snippet": "WAL & FTS5"},
        ],
    )
    monkeypatch.setattr(
        sourcebook.ingest,
        "extract_url",
        lambda url, ctx=None: (
            f"Fetched {url}",
            f"# Research Paper from {url}\n\n" + "Hybrid BM25 and vector retrieval improves recall by 31% while staying local. " * 30 + "\n",
            {},
        ),
    )

    res = sourcebook.deep_research(nb["id"], "local-first hybrid RAG", depth="quick", auto_brief=True)
    assert len(res["queries"]) >= 2
    assert len(res["ingested"]) == 2
    assert res["artifact"] is not None
    assert res["artifact"]["kind"] == "report"
    assert len(sourcebook.store.list_sources(nb["id"])) == 2


def test_visual_pdf_page_preview_with_highlight(isolated_data_dir: Path) -> None:
    import sourcebook

    fitz = pytest.importorskip("fitz")
    doc = fitz.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((72, 100), "SourceBook Visual Verification", fontsize=18)
    page.insert_text((72, 140), "WAL checkpointing cuts crash recovery latency by 84% under concurrent reads.", fontsize=12)
    pdf_bytes = doc.tobytes()
    doc.close()

    nb = sourcebook.store.create_notebook("PDF Preview Test")
    src = sourcebook.ingest.ingest_bytes(nb["id"], "report.pdf", pdf_bytes, content_type="application/pdf")
    detail = sourcebook.store.get_source_text(nb["id"], src["id"])
    assert detail["source"]["has_pdf_preview"] is True

    preview = sourcebook.ingest.render_pdf_page_preview(
        nb["id"],
        src["id"],
        page_num=1,
        highlight_text="WAL checkpointing cuts crash recovery latency by 84%",
    )
    assert preview["available"] is True
    assert preview["page"] == 1
    assert preview["total_pages"] == 1
    assert preview["highlighted"] is True
    assert preview["bytes"] > 1000


def test_cross_notebook_search_and_hermes_memory_bridge(isolated_data_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sourcebook = _load_sourcebook_pkg()

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes_home"))
    monkeypatch.setattr(sourcebook.runtime, "_probe_tool", lambda name: False)

    nb1 = sourcebook.store.create_notebook("Alpha Storage")
    nb2 = sourcebook.store.create_notebook("Beta Security")
    s1 = sourcebook.store.add_source(nb1["id"], "WAL.md", "Write-ahead logging enables concurrent snapshot isolation with 6 ms p95 latency.", kind="markdown")
    sourcebook.store.add_source(nb2["id"], "Auth.md", "OAuth tokens are redacted before every outbound LLM request.", kind="markdown")

    all_hits = sourcebook.store.search_all_notebooks("snapshot isolation latency")
    assert any(h["notebook_id"] == nb1["id"] for h in all_hits)
    scoped_hits = sourcebook.store.search_all_notebooks("OAuth tokens redacted", nb_filter=nb1["id"])
    assert all(h["notebook_id"] == nb1["id"] for h in scoped_hits)

    with pytest.raises(ValueError, match="Hermes memory is disabled"):
        sourcebook.save_to_memory(
            nb1["id"],
            "WAL snapshot isolation maintains 6 ms p95 latency under mixed workloads [[c:s_123456:0]].",
            title="WAL Latency",
            citations=[f"{s1['id']}:0"],
        )
    assert not (tmp_path / "hermes_home" / "memories" / "MEMORY.md").exists()

    dispatched: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(sourcebook.runtime, "_probe_tool", lambda name: name == "memory")

    def fake_memory_dispatch(tool_name: str, args: dict[str, Any], ctx: Any = None) -> str:
        dispatched.append((tool_name, args))
        return json.dumps({"success": True, "message": "Saved via native memory tool"})

    monkeypatch.setattr(sourcebook.runtime, "dispatch_tool", fake_memory_dispatch)
    mem_res = sourcebook.save_to_memory(
        nb1["id"],
        "WAL snapshot isolation maintains 6 ms p95 latency under mixed workloads [[c:s_123456:0]].",
        title="WAL Latency",
        citations=[f"{s1['id']}:0"],
    )
    assert mem_res["saved"] is True
    assert mem_res["backend"] == "hermes_memory_tool"
    assert dispatched and dispatched[0][0] == "memory"
    saved_txt = dispatched[0][1]["operations"][0]["content"]
    assert "[SourceBook · Alpha Storage]" in saved_txt
    assert "WAL.md" in saved_txt
    assert "[[c:" not in saved_txt

    import types

    store_dispatched: list[tuple[str, dict[str, Any], Any]] = []
    fake_store_obj = object()
    fake_mem_mod = types.ModuleType("tools.memory_tool")
    fake_mem_mod.load_on_disk_store = lambda: fake_store_obj
    monkeypatch.setitem(sys.modules, "tools.memory_tool", fake_mem_mod)

    fake_reg = types.SimpleNamespace(
        dispatch=lambda name, args, **kw: (
            store_dispatched.append((name, args, kw.get("store")))
            or json.dumps({"success": True, "message": "Saved via on-disk store"})
        )
    )
    fake_reg_mod = types.ModuleType("tools.registry")
    fake_reg_mod.registry = fake_reg
    monkeypatch.setitem(sys.modules, "tools.registry", fake_reg_mod)
    monkeypatch.setattr(
        sourcebook.runtime,
        "dispatch_tool",
        lambda name, args, ctx=None: json.dumps({"success": False, "error": "Memory is not available. It may be disabled in config or this environment."}),
    )
    hydrated_res = sourcebook.save_to_memory(nb1["id"], "Hydrated store path persists safely.")
    assert hydrated_res["saved"] is True
    assert store_dispatched and store_dispatched[0][2] is fake_store_obj


def test_ssrf_redirect_and_fail_closed_url_guard(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import http.server
    import threading
    import types

    sourcebook = _load_sourcebook_pkg()
    monkeypatch.delitem(sys.modules, "tools.url_safety", raising=False)
    monkeypatch.delitem(sys.modules, "tools", raising=False)

    class _BlockToolsSafety:
        def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> Any:
            if fullname == "tools" or fullname == "tools.url_safety":
                raise ImportError("tools.url_safety disabled")
            return None

    blocker = _BlockToolsSafety()
    sys.meta_path.insert(0, blocker)
    try:
        assert sourcebook.ingest._is_url_safe("https://example.com/article") is False
        assert sourcebook.runtime.is_safe_http_url("http://127.0.0.1/private") is False
    finally:
        sys.meta_path.remove(blocker)

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/start":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/private")
                self.end_headers()
                return
            if self.path == "/private":
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"PRIVATE-REDIRECT-TARGET")
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: Any) -> None:
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_port
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    fake_tools = types.ModuleType("tools")
    fake_safety = types.ModuleType("tools.url_safety")
    fake_safety.is_safe_url = lambda u: "/start" in str(u) and "/private" not in str(u)
    monkeypatch.setitem(sys.modules, "tools", fake_tools)
    monkeypatch.setitem(sys.modules, "tools.url_safety", fake_safety)
    monkeypatch.setattr(sourcebook.runtime, "_probe_tool", lambda name: False)

    try:
        with pytest.raises(ValueError, match="blocked by SSRF policy"):
            sourcebook.ingest.extract_url(f"http://127.0.0.1:{port}/start")
        assert sourcebook.runtime.fetch_image_bytes(f"http://127.0.0.1:{port}/start") is None

        class _FakeStreamResp:
            def __init__(self, target_url: str, redirect_to: str = "", body: bytes = b"") -> None:
                self.url = target_url
                self.is_redirect = bool(redirect_to)
                self.headers = {"location": redirect_to} if redirect_to else {"content-type": "text/plain"}
                self._body = body

            def __enter__(self) -> "_FakeStreamResp":
                return self

            def __exit__(self, *args: Any) -> None:
                return None

            def raise_for_status(self) -> None:
                return None

            def iter_bytes(self) -> Any:
                yield self._body[:4]
                yield self._body[4:]

        class _FakeClient:
            def __enter__(self) -> "_FakeClient":
                return self

            def __exit__(self, *args: Any) -> None:
                return None

            def stream(self, method: str, target_url: str, headers: Any = None) -> _FakeStreamResp:
                if "/start" in target_url:
                    return _FakeStreamResp(target_url, redirect_to=f"http://127.0.0.1:{port}/private")
                return _FakeStreamResp(target_url, body=b"0123456789ABCDEF")

        fake_safety.create_ssrf_safe_client = lambda **kw: _FakeClient()
        with pytest.raises(ValueError, match="Redirect target blocked by SSRF policy"):
            sourcebook.runtime.safe_http_get(f"http://127.0.0.1:{port}/start")
        fake_safety.is_safe_url = lambda u: "ok" in str(u)
        bounded_raw, _, _ = sourcebook.runtime.safe_http_get("https://example.org/ok", max_bytes=6)
        assert bounded_raw == b"012345"
    finally:
        srv.shutdown()
        srv.server_close()


def test_desktop_bundle_passes_syntax_and_house_lint() -> None:
    bundle = REPO_ROOT / "desktop" / "plugin.js"
    assert bundle.is_file()
    r1 = subprocess.run(["node", "--check", str(bundle)], capture_output=True, text=True, check=False)
    assert r1.returncode == 0, r1.stderr
    r2 = subprocess.run(["node", str(REPO_ROOT / "tests" / "lint_desktop.mjs")], capture_output=True, text=True, check=False)
    assert r2.returncode == 0, r2.stdout + r2.stderr


def test_45_doc_exact_regex_and_deep_find_lookup(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sourcebook = _load_sourcebook_pkg()
    monkeypatch.setenv("SOURCEBOOK_CONTEXT_BUDGET_CHARS", "12000")

    nb = sourcebook.store.create_notebook("45 Doc Corpus")
    filler = "General distributed consensus, replicated state machines, and storage compaction notes. " * 22
    src_ids: list[str] = []
    for idx in range(45):
        body = f"# Document {idx:02d}\n\n{filler}\n"
        if idx == 36:
            body += "\n## Special Calibration\n\nThe zx9-calibration-token settles at 42.7ms under peak fanout.\n"
        if idx in (11, 40):
            body += "\n## Failover\n\nCanary failover window must stay under 180 seconds.\n"
        s = sourcebook.store.add_source(nb["id"], f"doc_{idx:02d}.md", body, kind="markdown")
        src_ids.append(s["id"])

    exact_res = sourcebook.store.find_passages(nb["id"], "zx9-calibration-token", mode="exact")
    assert exact_res["sources_scanned"] == 45
    assert exact_res["sources_matched"] == 1
    assert exact_res["hits"][0]["source_id"] == src_ids[36]

    regex_res = sourcebook.store.find_passages(nb["id"], r"42\.\d+ms", mode="regex")
    assert regex_res["sources_matched"] == 1
    assert regex_res["hits"][0]["source_id"] == src_ids[36]

    missing_res = sourcebook.store.find_passages(nb["id"], "nonexistent-marker-999", mode="exact")
    assert missing_res["total_hits"] == 0
    assert missing_res["hits"] == []

    outline = sourcebook.store.corpus_outline(nb["id"])
    assert len(outline) == 45

    deep_ans = sourcebook.ask(nb["id"], "Where does zx9-calibration-token appear?", mode="deep_find", extractive=True)
    assert any(cid.startswith(src_ids[36]) for cid in deep_ans["citations"])
    assert deep_ans["retrieval"]["sources_scanned"] == 45
    assert deep_ans["retrieval"]["mode"] == "deep_find"

    exact_ans = sourcebook.ask(nb["id"], "zx9-calibration-token", mode="exact", extractive=True)
    assert any(cid.startswith(src_ids[36]) for cid in exact_ans["citations"])
    assert exact_ans["retrieval"]["exact_hits"] >= 1

    zero_ans = sourcebook.ask(nb["id"], "completely-absent-symbol-abc123", mode="exact", extractive=True)
    assert zero_ans["citations"] == []
    assert "No exact matches found" in zero_ans["answer"]


def test_mindmap_depth_crosslinks_and_expand_node(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("MindMap Interactive")
    sourcebook.store.add_source(
        nb["id"],
        "Storage.md",
        (
            "# Storage Engine\n\n"
            "Write-ahead logging isolates readers and boosts throughput by 4x across concurrent queries.\n\n"
            "## Checkpointing\n\n"
            "Adaptive checkpointing avoids tail latency spikes and bounds recovery replay time to 120ms.\n\n"
            "## Indexing\n\n"
            "FTS5 Porter stemming pairs with hashed local vectors for hybrid semantic recall.\n"
        ),
        kind="markdown",
    )
    sourcebook.store.add_source(
        nb["id"],
        "Scheduler.md",
        (
            "# Worker Scheduler\n\n"
            "Work-stealing queues keep CPU utilization balanced and cut tail latency spikes during batch indexing.\n\n"
            "## Backpressure\n\n"
            "Bounded semaphore queues prevent memory exhaustion under heavy ingestion throughput.\n"
        ),
        kind="markdown",
    )

    art = sourcebook.make(nb["id"], "mindmap", {"depth": "comprehensive", "extractive": True})
    spec = art["spec"]
    assert spec["root"]["children"]
    assert any(len(ch.get("summary") or "") > 40 for ch in spec["root"]["children"])
    assert isinstance(spec.get("links"), list) and len(spec["links"]) >= 1

    target_node_id = spec["root"]["children"][0]["id"]
    before_kids = len(spec["root"]["children"][0].get("children") or [])
    expanded = sourcebook.expand_mindmap_node(nb["id"], art["id"], target_node_id, prompt="tail latency spikes")
    after_kids = len(expanded["spec"]["root"]["children"][0].get("children") or [])
    assert after_kids > before_kids


def test_audio_overview_custom_duration_and_unclipped_tts(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("Long Podcast")
    paragraphs = [
        f"## Finding {i}\n\nBenchmark trial {i} demonstrated {10 + i}% throughput improvement with {20 + i}ms p95 latency across distributed replicas."
        for i in range(1, 20)
    ]
    sourcebook.store.add_source(nb["id"], "Benchmarks.md", "# Trials\n\n" + "\n\n".join(paragraphs), kind="markdown")

    short_art = sourcebook.make(nb["id"], "audio", {"target_minutes": 2, "extractive": True, "skip_audio": True})
    long_art = sourcebook.make(nb["id"], "audio", {"target_minutes": 18, "extractive": True, "skip_audio": True})

    assert short_art["spec"]["target_minutes"] == 2
    assert long_art["spec"]["target_minutes"] == 18
    assert len(short_art["spec"]["turns"]) <= 10
    assert len(long_art["spec"]["turns"]) >= 40
    assert len(long_art["spec"].get("chapters") or []) >= 2

    calls: list[str] = []
    monkeypatch.setattr(sourcebook.runtime, "_probe_tool", lambda name: name == "text_to_speech")

    def fake_dispatch(tool_name: str, args: dict[str, Any], ctx: Any = None) -> None:
        calls.append(args["text"])
        Path(args["output_path"]).write_bytes(b"ID3" + (b"\x00" * 512))

    monkeypatch.setattr(sourcebook.runtime, "dispatch_tool", fake_dispatch)
    turns = [{"speaker": "Alex" if i % 2 == 0 else "Maya", "text": f"Turn {i} spoken sentence."} for i in range(22)]
    audio_bytes, engine = sourcebook.audio.synthesize_dialogue_with_engine(turns)
    assert engine == "hermes_tts"
    assert audio_bytes is not None and len(audio_bytes) > 512
    assert len(calls) == 22


def test_universal_studio_revise_and_v011_api_routes(isolated_data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    sourcebook = _load_sourcebook_pkg()
    spec = importlib.util.spec_from_file_location("sourcebook_api_v011_mod", REPO_ROOT / "dashboard" / "plugin_api.py")
    assert spec and spec.loader
    api_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api_mod)

    app = FastAPI()
    app.include_router(api_mod.router, prefix="/api/plugins/sourcebook")
    client = TestClient(app)

    nb = client.post("/api/plugins/sourcebook/notebooks", json={"title": "V011 API"}).json()
    client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/sources",
        json={
            "title": "System Notes",
            "text": "# Kernel\n\nLock-free ring buffers achieve 12.4M ops/sec under contention.\n\n## Cache\n\nEpoch-based reclamation cuts pause jitter to 80us.",
            "kind": "markdown",
        },
    )

    outline = client.get(f"/api/plugins/sourcebook/notebooks/{nb['id']}/sources/outline")
    assert outline.status_code == 200
    assert len(outline.json()) == 1

    find_exact = client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/find",
        json={"query": "12.4M ops/sec", "mode": "exact"},
    )
    assert find_exact.status_code == 200
    assert find_exact.json()["total_hits"] == 1

    bad_regex = client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/find",
        json={"query": "[unclosed", "mode": "regex"},
    )
    assert bad_regex.status_code == 400

    search_exact = client.get("/api/plugins/sourcebook/search", params={"q": "80us", "nb": nb["id"], "mode": "exact"})
    assert search_exact.status_code == 200
    assert len(search_exact.json()) == 1

    fake_mp3 = b"ID3" + (b"\x00" * 1024)
    monkeypatch.setattr(sourcebook.audio, "synthesize_dialogue_mp3", lambda turns, **kw: fake_mp3)

    report_art = sourcebook.make(nb["id"], "report", {"extractive": True})
    revised_report = sourcebook.revise_artifact(nb["id"], report_art["id"], "Focus on cache reclamation jitter", {"extractive": True})
    assert "Focused revision" in revised_report["spec"]["markdown"]

    audio_art = sourcebook.make(nb["id"], "audio", {"target_minutes": 3, "extractive": True})
    assert audio_art["has_audio"] is True
    revised_audio = sourcebook.revise_artifact(nb["id"], audio_art["id"], "Extend deeper on ring buffers", {"target_minutes": 10, "extractive": True})
    assert revised_audio["has_audio"] is True
    assert len(revised_audio["spec"]["turns"]) > len(audio_art["spec"]["turns"])

    mm_art = sourcebook.make(nb["id"], "mindmap", {"extractive": True})
    root_id = mm_art["spec"]["root"]["id"]
    exp_job = client.post(
        f"/api/plugins/sourcebook/notebooks/{nb['id']}/artifacts/{mm_art['id']}/mindmap/expand",
        json={"node_id": root_id, "prompt": "cache reclamation"},
    )
    assert exp_job.status_code == 200
    jid = exp_job.json()["job"]
    st = {}
    for _ in range(40):
        st = client.get(f"/api/plugins/sourcebook/jobs/{jid}").json()
        if st["status"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert st["status"] == "done"


def test_claim_ledger_thousands_separators_and_strict_numeric_guard(isolated_data_dir: Path) -> None:
    sourcebook = _load_sourcebook_pkg()
    g = sourcebook.ground

    assert g._extract_numbers("Revenue reached 350 000 EUR and 1\u00a0250\u202f000 USD.") == {"350000", "1250000"}
    assert g._extract_numbers("Growth hit 1 250,75% on 1,500 orders.") == {"1250.75%", "1500"}
    assert g._extract_numbers("Taux de 14,5% sur 1'250'000 unités.") == {"14.5%", "1250000"}

    chunks_by_id = {
        "s_fr1:0": {
            "id": "s_fr1:0",
            "source_id": "s_fr1",
            "text": "Le chiffre d'affaires annuel atteint 350 000 euros en 2025 avec 14,5% de marge.",
        }
    }
    titles = {"s_fr1": "Rapport Financier"}

    accurate = g.verify_claims(
        "Le chiffre d'affaires annuel atteint 350 000 euros en 2025 avec 14.5% de marge [[c:s_fr1:0]].",
        chunks_by_id,
        titles,
    )
    assert accurate and accurate[0]["verdict"] == "supported"
    assert accurate[0]["numeric_mismatch"] is False

    fabricated_thousands = g.verify_claims(
        "Le chiffre d'affaires annuel atteint 150 000 euros selon le bilan [[c:s_fr1:0]].",
        chunks_by_id,
        titles,
    )
    assert fabricated_thousands and fabricated_thousands[0]["verdict"] == "partial"
    assert fabricated_thousands[0]["numeric_mismatch"] is True

    partial_hallucination = g.verify_claims(
        "Le chiffre d'affaires atteint 350 000 euros en 2025 avec 99% de marge [[c:s_fr1:0]].",
        chunks_by_id,
        titles,
    )
    assert partial_hallucination and partial_hallucination[0]["verdict"] == "partial"
    assert partial_hallucination[0]["numeric_mismatch"] is True


def test_cjk_tokenization_search_and_migration(isolated_data_dir: Path) -> None:
    import sqlite3

    sourcebook = _load_sourcebook_pkg()
    nb = sourcebook.store.create_notebook("CJK Search Lab")
    target = sourcebook.store.add_source(
        nb["id"],
        "Cloud Drive Notes",
        "我们的云盘提供全文检索、智能摘要与 AI 搜索功能，支持离线同步。",
        kind="markdown",
    )
    sourcebook.store.add_source(
        nb["id"],
        "English AI Benchmarks",
        "Our AI agent runs distributed AI inference and AI evaluation pipelines for AI teams.",
        kind="markdown",
    )
    sourcebook.store.add_source(
        nb["id"],
        "Japanese & Korean Specs",
        "高速検索エンジンの比較結果と、분산 검색 엔진 성능 벤치마크 보고서です。",
        kind="markdown",
    )

    zh_hits = sourcebook.store.search(nb["id"], "云盘有哪些 AI 功能", k=3)
    assert zh_hits
    assert zh_hits[0]["source_id"] == target["id"]

    ja_hits = sourcebook.store.search(nb["id"], "検索エンジン", k=3)
    assert ja_hits and "高速検索エンジン" in ja_hits[0]["text"]

    ko_hits = sourcebook.store.search(nb["id"], "검색 엔진 성능", k=3)
    assert ko_hits and "분산 검색 엔진" in ko_hits[0]["text"]

    en_short = sourcebook.store.search(nb["id"], "AI", k=3)
    assert en_short and any("AI" in h["text"] for h in en_short)

    db_path = sourcebook.store.nb_dir(nb["id"]) / "index.sqlite"
    with sqlite3.connect(str(db_path)) as con:
        con.execute("PRAGMA user_version = 1")
        row = con.execute("SELECT id, source_id, text, heading FROM chunks WHERE source_id=?", (target["id"],)).fetchone()
        con.execute("DELETE FROM chunks_fts WHERE id=?", (row[0],))
        con.execute("INSERT INTO chunks_fts(id, source_id, text, heading) VALUES(?,?,?,?)", row)
        con.commit()

    upgraded_hits = sourcebook.store.search(nb["id"], "离线同步", k=3)
    assert upgraded_hits and upgraded_hits[0]["source_id"] == target["id"]
    with sqlite3.connect(str(db_path)) as con:
        assert con.execute("PRAGMA user_version").fetchone()[0] == 2
