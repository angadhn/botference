"""Summoned build agents and /parallel (core/summon.py, botference.py)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "core"))

import summon  # noqa: E402
from botference import InputKind, parse_input  # noqa: E402
from cli_adapters import AdapterResponse, ToolSummary  # noqa: E402

from test_botference import MockAdapter, MockUI, _make_botference, _ok  # noqa: E402


# ── parsing ───────────────────────────────────────────────


class TestParseSummon:
    def test_a_one_line_brief(self):
        text = "I have enough.\n\nsummon: build the landing page, dark theme\n"
        assert summon.parse_summon_request(text) == "build the landing page, dark theme"

    def test_a_levelled_artifact_line_ends_a_brief_like_a_plain_one(self):
        for marker in ("artifact: a/b.html", "artifact[primary]: a/b.html",
                       "artifact[supporting]: a/b.json", "artifact[working]: a/b.png"):
            text = f"summon: build the page\n  save it in a/\n{marker}\n"
            assert summon.parse_summon_request(text) == "build the page save it in a/", marker

    def test_continuation_lines_join_the_brief(self):
        text = ("Let me send this out.\n"
                "summon: build a one-file HTML report\n"
                "  from projects/acta/notes.md, four sections,\n"
                "  save under projects/acta/artifacts/\n"
                "\n"
                '{"status": "continuing", "next": "@user"}')
        brief = summon.parse_summon_request(text)
        assert brief.startswith("build a one-file HTML report from projects/acta")
        assert brief.endswith("projects/acta/artifacts/")
        assert "status" not in brief

    def test_markdown_wrapping_is_peeled(self):
        assert summon.parse_summon_request("- **summon: make it**") == "make it"

    def test_a_fenced_line_is_code(self):
        assert summon.parse_summon_request("```\nsummon: not this\n```") is None

    def test_an_empty_brief_is_no_brief(self):
        assert summon.parse_summon_request("summon:") is None
        assert summon.parse_summon_request("nothing here") is None

    def test_the_first_summon_wins(self):
        text = "summon: first\n\nsummon: second"
        assert summon.parse_summon_request(text) == "first"


# ── builder spec ──────────────────────────────────────────


class TestBuilderSpec:
    def test_several_lines_are_several_briefs_in_order(self):
        text = ("Five students, five letters: running five agents in parallel.\n\n"
                "summon: letter for Ada — sources in projects/letters/ada/, output ada.docx\n"
                "summon: letter for Bo — sources in projects/letters/bo/, output bo.docx\n"
                "  the second line of Bo's brief\n"
                "summon: letter for Ada — sources in projects/letters/ada/, output ada.docx\n"
                "summon:\n")
        briefs = summon.parse_summon_requests(text)
        assert briefs == [
            "letter for Ada — sources in projects/letters/ada/, output ada.docx",
            "letter for Bo — sources in projects/letters/bo/, output bo.docx the second line of Bo's brief",
        ]
        assert summon.parse_summon_request(text) == briefs[0]

    def test_the_budget_is_six_unless_the_file_says_otherwise(self, tmp_path):
        assert summon.summon_budget(None) == 6
        assert summon.summon_budget(tmp_path) == 6
        (tmp_path / "context-budgets.json").write_text(json.dumps({"builder": {"parallel": 3}}))
        assert summon.summon_budget(tmp_path) == 3
        (tmp_path / "context-budgets.json").write_text(json.dumps({"builder": {"parallel": "0"}}))
        assert summon.summon_budget(tmp_path) == 1
        # …and the key never reaches the builder's spec
        assert "parallel" not in summon.builder_spec("claude", tmp_path)

    def test_siblings_are_named_in_the_prompt_and_the_brief_itself_is_not(self):
        p = summon.builder_prompt(
            brief="letter for Ada", summoner="claude", history="",
            artifacts_dir="projects/p/artifacts", project_root="/w",
            siblings=["letter for Ada", "letter for Bo", "letter for Cy"],
        )
        assert "Others building beside you" in p
        assert "2 other build agents are working at the same time" in p
        assert "- letter for Bo" in p and "- letter for Cy" in p
        assert "- letter for Ada" not in p
        assert "Keep to your own brief and your own files" in p
        alone = summon.builder_prompt(
            brief="letter for Ada", summoner="claude", history="",
            artifacts_dir="projects/p/artifacts", project_root="/w", siblings=["letter for Ada"],
        )
        assert "Others building beside you" not in alone

    def test_imagegen_is_an_explicit_capability_not_a_keyword_guess(self):
        assert summon.builder_task('[imagegen] Paint a botanical illustration') == 'imagegen'
        assert summon.builder_task('[IMAGEGEN] Create artwork') == 'imagegen'
        assert summon.builder_task('Annotate an existing image of a scientific chart') == 'build'
        assert summon.builder_task('Explain how imagegen works in a document') == 'build'

    def test_the_default_builder_is_opus_5_6(self):
        assert summon.DEFAULT_BUILDER["model"] == "claude-opus-5-6"
        assert summon.builder_label({"model": "claude-opus-5-6", "effort": "high"}) == "Claude Opus 5.6 (high)"

    def test_imagegen_routes_either_summoner_to_the_rooms_codex_model(self, tmp_path, monkeypatch):
        monkeypatch.setenv('BOTFERENCE_BUILDER_CLI', 'claude')
        monkeypatch.setenv('BOTFERENCE_BUILDER_MODEL', 'claude-opus-5-6')
        (tmp_path / 'context-budgets.json').write_text(json.dumps({
            'builder': {'cli': 'claude', 'model': 'claude-opus-5-6',
                        'for': {'codex': {'cli': 'claude'}}}}))
        for who in ['claude', 'codex']:
            spec = summon.builder_spec(who, tmp_path, task='imagegen', codex_model='gpt-6-sol')
            assert (spec['cli'], spec['model'], spec['task']) == ('codex', 'gpt-6-sol', 'imagegen')
            assert spec['unsandboxed_commands'] == []
        assert summon.builder_spec('codex', tmp_path)['cli'] == 'claude'

    def test_imagegen_has_its_own_optional_settings(self, tmp_path):
        (tmp_path / 'context-budgets.json').write_text(json.dumps({
            'builder': {'tasks': {'imagegen': {'model': 'gpt-6-sol', 'effort': 'medium', 'timeout_s': 600}}}}))
        spec = summon.builder_spec('claude', tmp_path, task='imagegen')
        assert (spec['model'], spec['effort'], spec['timeout_s']) == ('gpt-6-sol', 'medium', 600)

    def test_image_builder_enables_native_tool_without_broadening_sandbox(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        spec = summon.builder_spec('claude', tmp_path, task='imagegen')
        adapter = c._make_builder(spec)
        assert adapter.image_generation is True
        assert 'features.image_generation=true' in adapter._build_send_cmd('make an image')
        assert 'features.image_generation=true' in adapter._build_resume_cmd('refine it')
        assert adapter._build_send_cmd('--- builder prompt')[-2:] == ['--', '--- builder prompt']
        assert adapter._build_resume_cmd('--- follow-up')[-2:] == ['--', '--- follow-up']
        assert adapter.sandbox == 'workspace-write'
        ordinary = c._make_builder({**spec, 'task': 'build'})
        assert adapter.network_access == ordinary.network_access
        assert adapter.add_dirs == ordinary.add_dirs
        assert adapter.cwd == ordinary.cwd
        assert '--dangerously-bypass-approvals-and-sandbox' not in adapter._build_send_cmd('make an image')

    def test_image_builder_prompt_requires_real_generation_and_saved_output(self):
        p = summon.builder_prompt(brief='[imagegen] paint a fern', summoner='claude', history='',
                                  artifacts_dir='work/artifacts', project_root='/w', task='imagegen')
        assert '$imagegen' in p and 'built-in image_gen' in p
        assert 'actual generated output' in p and 'Verify that the final file exists' in p
        assert 'Do not generate substitutes' in p

    def test_defaults_are_opus_5_5_high(self, tmp_path, monkeypatch):
        for env in ("BOTFERENCE_BUILDER_CLI", "BOTFERENCE_BUILDER_MODEL",
                    "BOTFERENCE_BUILDER_EFFORT"):
            monkeypatch.delenv(env, raising=False)
        spec = summon.builder_spec("claude", tmp_path)
        assert spec["cli"] == "claude"
        assert spec["model"] == "claude-opus-5-6"
        assert spec["effort"] == "high"
        assert spec["timeout_s"] == 0, "no cap by default: a build runs until it is done"

    def test_the_repo_budgets_file_names_the_builder(self, monkeypatch):
        for env in ("BOTFERENCE_BUILDER_CLI", "BOTFERENCE_BUILDER_MODEL",
                    "BOTFERENCE_BUILDER_EFFORT"):
            monkeypatch.delenv(env, raising=False)
        repo = Path(__file__).resolve().parent.parent
        spec = summon.builder_spec("codex", repo)
        assert spec["model"] == "claude-opus-5-6"

    def test_a_per_summoner_override(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_BUILDER_MODEL", raising=False)
        monkeypatch.delenv("BOTFERENCE_BUILDER_CLI", raising=False)
        monkeypatch.delenv("BOTFERENCE_BUILDER_EFFORT", raising=False)
        (tmp_path / "context-budgets.json").write_text(json.dumps({
            "builder": {"model": "claude-opus-5-6", "effort": "high",
                        "for": {"codex": {"cli": "codex", "model": "gpt-6-sol",
                                          "effort": "xhigh"}}},
        }))
        assert summon.builder_spec("claude", tmp_path)["model"] == "claude-opus-5-6"
        codex = summon.builder_spec("codex", tmp_path)
        assert (codex["cli"], codex["model"], codex["effort"]) == ("codex", "gpt-6-sol", "xhigh")

    def test_env_wins_over_the_file(self, tmp_path, monkeypatch):
        monkeypatch.setenv("BOTFERENCE_BUILDER_MODEL", "claude-fable-5-1")
        assert summon.builder_spec("claude", tmp_path)["model"] == "claude-fable-5-1"

    def test_an_unlimited_builder_has_no_adapter_timeout(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_BUILDER_MODEL", raising=False)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        a = c._make_builder(summon.builder_spec("claude", tmp_path))
        assert a.timeout is None
        (tmp_path / "context-budgets.json").write_text(json.dumps({"builder": {"timeout_s": 600}}))
        a2 = c._make_builder(summon.builder_spec("claude", tmp_path))
        assert a2.timeout == 600

    def test_blender_runs_outside_the_builders_sandbox(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_BUILDER_MODEL", raising=False)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        spec = summon.builder_spec("claude", tmp_path)
        assert spec["unsandboxed_commands"] == ["blender *"]
        a = c._make_builder(spec)
        assert "blender *" in a.settings["sandbox"]["excludedCommands"]
        assert a.settings["sandbox"]["enabled"] is True, "the rest stays sandboxed"
        p = summon.builder_prompt(brief="b", summoner="claude", history="", artifacts_dir="x",
                                  project_root="/w", unsandboxed=spec["unsandboxed_commands"])
        assert "`blender *`" in p and "not through a shell script" in p
        # the bots' own sessions are untouched
        assert "excludedCommands" not in json.dumps(c.claude.settings or {})

    def test_ui_and_logic_tags_choose_the_builder_whoever_summoned(self, tmp_path, monkeypatch):
        monkeypatch.setenv("BOTFERENCE_BUILDER_CLI", "claude")
        assert summon.builder_task("[ui] restyle the header") == "ui"
        assert summon.builder_task("[LOGIC] fix the parser") == "logic"
        for who in ("claude", "codex"):
            ui = summon.builder_spec(who, tmp_path, task="ui", codex_model="gpt-6-astra")
            assert (ui["cli"], ui["model"], ui["effort"]) == ("claude", "claude-opus-5-6", "high")
            logic = summon.builder_spec(who, tmp_path, task="logic", codex_model="gpt-6-astra")
            assert (logic["cli"], logic["model"]) == ("codex", "gpt-6-astra")

    def test_tagged_builders_have_their_own_optional_settings(self, tmp_path):
        (tmp_path / "context-budgets.json").write_text(json.dumps({
            "builder": {"model": "claude-fable-5-1", "tasks": {
                "ui": {"effort": "max"}, "logic": {"model": "gpt-6-sol"}}}}))
        assert summon.builder_spec("codex", tmp_path, task="ui")["effort"] == "max"
        assert summon.builder_spec("claude", tmp_path, task="logic")["model"] == "gpt-6-sol"

    def test_builder_prompt_carries_the_test_rule(self):
        p = summon.builder_prompt(brief="[logic] fix it", summoner="codex", history="",
                                  artifacts_dir="work/artifacts", project_root="/w", task="logic")
        assert "One test per behaviour, no snapshot tests" in p

    def test_labels(self):
        assert summon.builder_label({"model": "claude-opus-5-6", "effort": "high"}) == "Claude Opus 5.6 (high)"
        assert summon.builder_label({"model": "gpt-6-sol", "effort": "xhigh"}) == "GPT-6 Sol (xhigh)"

    def test_prompt_carries_brief_summoner_and_report_rule(self):
        p = summon.builder_prompt(
            brief="build X", summoner="codex", history="[User said:]\nhi",
            artifacts_dir="projects/p/artifacts", project_root="/w",
        )
        assert "summoned by Codex" in p
        assert "build X" in p
        assert "projects/p/artifacts" in p
        assert "artifact[primary]: <path" in p
        assert "artifact[supporting]:" in p and "artifact[working]:" in p
        assert "Do not summon anyone yourself" in p
        assert "[User said:]" in p


# ── a browser-plugin blog/book lane fixes the artifacts folder ──


class TestSiteArtifactsOverride:
    """BOTFERENCE_PLAN_ARTIFACTS_DIR (frontends/plugin/chat.mjs, blog lanes).

    A redrawn textbook figure once landed in the Botference repo under
    projects/plugin-pages/artifacts/; on a blog or book lane the folder is
    the site's own scratch, and the builder and the room are told so.
    """

    def test_the_override_replaces_projects_artifacts(self, tmp_path, monkeypatch):
        site = tmp_path / "book"
        scratch = site / ".botference" / "plugin" / "artifacts"
        monkeypatch.setenv("BOTFERENCE_PLAN_ARTIFACTS_DIR", str(scratch))
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c._artifacts_dir_display() == str(scratch)
        assert not str(c._artifacts_dir_display()).startswith(str(c.paths.project_root / "projects"))

    def test_a_relative_override_is_ignored(self, tmp_path, monkeypatch):
        monkeypatch.setenv("BOTFERENCE_PLAN_ARTIFACTS_DIR", "relative/dir")
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c._artifacts_dir_display() in ("work/artifacts",) or \
            c._artifacts_dir_display().startswith("projects/")

    def test_the_builder_prompt_carries_the_placement_rule(self):
        p = summon.builder_prompt(
            brief="redraw fig 1", summoner="claude", history="",
            artifacts_dir="/r/book/.botference/plugin/artifacts", project_root="/r/book",
            deliverables_note="--- This is the reader's own Jupyter Book ---\nplace it yourself",
            artifacts_link="/files/site-artifacts/book-abc",
        )
        assert "Working directory: /r/book" in p
        assert "/r/book/.botference/plugin/artifacts/" in p
        assert "not a finished picture" in p
        assert "place it yourself" in p
        assert "artifact[primary]: its absolute path" in p
        assert "/files/site-artifacts/book-abc/<name>" in p

    def test_the_deliverables_note_names_the_site_folder(self):
        from room_prompts import deliverables_note
        plain = deliverables_note()
        assert "projects/<project-id>/artifacts/" in plain
        site = deliverables_note("/r/book/.botference/plugin/artifacts", "/files/site-artifacts/k")
        assert "/r/book/.botference/plugin/artifacts/" in site
        assert "projects/<project-id>/artifacts/" not in site
        assert "the user has nothing to copy" in site
        assert "/files/site-artifacts/k/<name>" in site
        assert "tunnels" in site

    @pytest.mark.asyncio
    async def test_a_summon_on_a_site_lane_gets_the_site_folder(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_BUILDER_MODEL", raising=False)
        site = tmp_path / "book"
        site.mkdir()
        scratch = site / ".botference" / "plugin" / "artifacts"
        monkeypatch.setenv("BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS", str(site))
        monkeypatch.setenv("BOTFERENCE_PLAN_ARTIFACTS_DIR", str(scratch))
        monkeypatch.setenv("BOTFERENCE_PLAN_ARTIFACTS_LINK", "/files/site-artifacts/book-k")
        monkeypatch.setenv("BOTFERENCE_SUMMON_PLACEMENT", "PLACEMENT RULE HERE")
        builder = MockAdapter([_ok("Built it.")])
        c, _, _, ui, _ = _bot_with_summon(
            tmp_path, summoner_reply="Enough.\nsummon: redraw figure 1", builder=builder,
        )
        await c.handle_input("@claude redraw it", ui)
        prompt = builder.send_calls[0]
        assert str(scratch) in prompt
        assert "PLACEMENT RULE HERE" in prompt
        assert "projects/plugin-pages" not in prompt
        assert "/files/site-artifacts/book-k/<name>" in prompt


# ── the controller runs the agent ─────────────────────────


class MetaUI(MockUI):
    """A UI that also records the agent metadata a room entry carries."""

    def __init__(self):
        super().__init__()
        self.agent_entries: list[tuple[str, str, dict]] = []
        self.stream_events: list[dict] = []

    def add_room_entry(self, speaker, text, blocks=None, *, stream_id="",
                       restored=False, agent=None):
        self.room_entries.append((speaker, text))
        self.room_blocks.append(blocks)
        if agent:
            self.agent_entries.append((speaker, text, dict(agent)))

    def stream_event(self, event):
        self.stream_events.append(event)


def _bot_with_summon(tmp_path, *, summoner_reply: str, builder: MockAdapter,
                     codex_reply: str = "Codex says hi"):
    claude_resps = [_ok(summoner_reply), _ok("Open the page; it is done.")]
    c, claude, codex, _ = _make_botference(
        claude_responses=claude_resps,
        codex_responses=[_ok(codex_reply)],
        tmp_path=tmp_path,
    )
    ui = MetaUI()
    made: list[dict] = []

    def fake_make_builder(spec):
        made.append(spec)
        return builder

    c._make_builder = fake_make_builder  # type: ignore[method-assign]
    return c, claude, codex, ui, made


@pytest.mark.asyncio
class TestSummonInChat:
    async def test_image_request_selects_codex_and_keeps_the_visible_agent_card(self, tmp_path):
        builder = MockAdapter([_ok('Created fern.png.\nartifact: work/artifacts/fern.png')])
        c, claude, codex, ui, made = _bot_with_summon(tmp_path,
            summoner_reply='summon: [imagegen] Make a watercolor fern', builder=builder)
        await c.handle_input('@claude create an illustration', ui)
        assert made[0]['cli'] == 'codex'
        assert made[0]['task'] == 'imagegen'
        assert '$imagegen' in builder.send_calls[0]
        cards = [e for e in ui.agent_entries if e[2]['card'] == 'report']
        assert cards[-1][2]['task'] == 'imagegen'
        assert cards[-1][2]['cli'] == 'codex'
        assert cards[-1][2]['status'] == 'done'

    async def test_a_summon_line_runs_the_builder_and_nests_its_report(
        self, tmp_path, monkeypatch,
    ):
        monkeypatch.delenv("BOTFERENCE_BUILDER_MODEL", raising=False)
        builder = MockAdapter([_ok(
            "Built projects/p/artifacts/index.html.\nartifact: projects/p/artifacts/index.html"
        )])
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path,
            summoner_reply="I have enough.\nsummon: build the page from the outline",
            builder=builder,
        )
        await c.handle_input("@claude let's build it", ui)

        # the builder got the brief, the summoner and the room
        assert made and made[0]["model"] == "claude-opus-5-6"
        assert len(builder.send_calls) == 1
        prompt = builder.send_calls[0]
        assert "build the page from the outline" in prompt
        assert "summoned by Claude" in prompt
        assert "let's build it" in prompt

        # the reader saw a working card, then the report, both nested
        cards = [e for e in ui.agent_entries if e[2]["card"] == "report"]
        assert [e[2]["status"] for e in cards] == ["working", "done"]
        assert cards[0][2]["summoned_by"] == "claude"
        assert cards[0][2]["label"] == "Claude Opus 5.6 (high)"
        assert cards[1][1].startswith("Built projects/p/artifacts/index.html")
        # the parent is the summoner's own message
        parent = cards[0][2]["parent_stream_id"]
        assert parent and ":claude:" in parent
        assert cards[0][2]["id"] == cards[1][2]["id"]

        # the report is in the shared history in the agent's own name, and
        # the summoner was woken once with it
        agent_turns = [e for e in c.transcript.entries if e.speaker == "agent"]
        assert len(agent_turns) == 1
        assert "summoned by Claude, done" in agent_turns[0].text
        assert len(claude.resume_calls) == 1
        assert "has done" in claude.resume_calls[0]
        assert "Open the page; it is done." in [t for sp, t in ui.room_entries if sp == "claude"]

        # one history entry for the card, holding the outcome
        saved = [r for r in c._room_history if r.meta]
        assert len(saved) == 1 and saved[0].meta["status"] == "done"

    async def test_the_wake_up_may_chain_another_build_and_the_rounds_run_out(self, tmp_path):
        builder = MockAdapter([_ok("built %d" % i) for i in range(10)])
        # the wake-up reply summons again, and again, and again…
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: first build", builder=builder,
        )
        claude._responses = [_ok("summon: first build")] + [
            _ok("summon: round %d fix" % i) for i in range(2, 10)]
        await c.handle_input("@claude go", ui)
        # round 1 + three chained rounds, then the runaway stop
        assert len(builder.send_calls) == summon.SUMMON_ROUNDS
        assert any("round 2 fix" in p for p in builder.send_calls)
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("Stopping here so the user can look" in t and "carry on" in t for t in notes)
        # …and the floor came back: no further wake-up after the stop
        assert len(claude.resume_calls) == summon.SUMMON_ROUNDS

    async def test_several_summon_lines_run_at_once_and_wake_the_summoner_once(self, tmp_path):
        import time as _time

        class Slow(MockAdapter):
            """Each build takes a moment, and notes when it ran: two that
            overlap in time ran at the same time."""
            spans: list[tuple[float, float]] = []

            async def send(self, prompt):
                self.send_calls.append(prompt)
                t0 = _time.monotonic()
                await asyncio.sleep(0.05)
                Slow.spans.append((t0, _time.monotonic()))
                n = len(Slow.spans)
                return _ok(f"Built letter {n}.\nartifact: projects/p/artifacts/letter{n}.docx")
        Slow.spans = []
        builder = Slow()
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path,
            summoner_reply=("Running three agents in parallel, one per student.\n\n"
                            "summon: letter for Ada, output ada.docx\n"
                            "summon: letter for Bo, output bo.docx\n"
                            "summon: letter for Cy, output cy.docx\n"),
            builder=builder,
        )
        await c.handle_input("@claude write the letters", ui)
        # three builders, each told who is beside it
        assert len(builder.send_calls) == 3
        assert all("Others building beside you" in p for p in builder.send_calls)
        beside = builder.send_calls[0].split("--- Others building beside you ---")[1].split("--- ")[0]
        assert "letter for Bo" in beside and "letter for Cy" in beside and "letter for Ada" not in beside
        # …and they overlapped: the three ran at the same time, not in turn
        starts = sorted(s for s, _ in Slow.spans)
        ends = sorted(e for _, e in Slow.spans)
        assert starts[-1] < ends[0], Slow.spans
        # three cards, three ids, one parent; each went working → done
        cards = [e for e in ui.agent_entries if e[2]["card"] == "report"]
        ids = {e[2]["id"] for e in cards}
        assert len(ids) == 3
        assert len({e[2]["parent_stream_id"] for e in cards}) == 1
        for aid in ids:
            assert [e[2]["status"] for e in cards if e[2]["id"] == aid] == ["working", "done"]
        # the room was told it is parallel
        assert any("running 3 build agents at the same time" in t for sp, t in ui.room_entries if sp == "system")
        # three reports in the history, one wake-up naming all three
        agent_turns = [e for e in c.transcript.entries if e.speaker == "agent"]
        assert len(agent_turns) == 3
        assert len(claude.resume_calls) == 1
        assert "3 build agents" in claude.resume_calls[0] and "have finished" in claude.resume_calls[0]

    async def test_more_than_the_width_run_in_waves_not_refused(self, tmp_path, monkeypatch):
        monkeypatch.setattr(summon, "SUMMON_BUDGET", 2)
        import time as _time

        class Slow(MockAdapter):
            live = 0
            peak = 0

            async def send(self, prompt):
                self.send_calls.append(prompt)
                Slow.live += 1
                Slow.peak = max(Slow.peak, Slow.live)
                await asyncio.sleep(0.03)
                Slow.live -= 1
                return _ok("built")
        builder = Slow()
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path,
            summoner_reply="summon: one\nsummon: two\nsummon: three\nsummon: four\nsummon: five\n",
            builder=builder,
        )
        await c.handle_input("@claude go", ui)
        assert len(builder.send_calls) == 5, "every brief ran"
        assert Slow.peak == 2, Slow.peak
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("5 build agents" in t and "2 at a time" in t for t in notes)
        assert not any("Ask for them yourself" in t for t in notes)
        assert len(claude.resume_calls) == 1

    async def test_the_turn_cap_stops_a_runaway(self, tmp_path, monkeypatch):
        monkeypatch.setattr(summon, "SUMMON_TURN_CAP", 3)
        builder = MockAdapter([_ok("built")] * 6)
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: a\nsummon: b\nsummon: c\nsummon: d\n", builder=builder,
        )
        await c.handle_input("@claude go", ui)
        assert len(builder.send_calls) == 0, "four at once is over a cap of three: none run"
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("Stopping here" in t for t in notes)

    async def test_a_failed_builder_is_a_report_not_a_crash(self, tmp_path):
        class Boom(MockAdapter):
            async def send(self, prompt):
                raise RuntimeError("no such model")
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: build it", builder=Boom(),
        )
        await c.handle_input("@claude go", ui)
        cards = [e for e in ui.agent_entries if e[2]["card"] == "report"]
        assert cards[-1][2]["status"] == "failed"
        assert "no such model" in cards[-1][1]
        assert "has failed" in claude.resume_calls[0]

    async def test_esc_mid_build_leaves_a_cancelled_card_not_working(self, tmp_path):
        class Hang(MockAdapter):
            async def send(self, prompt):
                await asyncio.Event().wait()
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: build it", builder=Hang(),
        )
        turn = asyncio.create_task(c.handle_input("@claude go", ui))
        for _ in range(200):
            if any(e[2]["card"] == "report" for e in ui.agent_entries):
                break
            await asyncio.sleep(0.01)
        turn.cancel()  # what Esc does to the turn
        with pytest.raises(asyncio.CancelledError):
            await turn
        cards = [e for e in ui.agent_entries if e[2]["card"] == "report"]
        assert [e[2]["status"] for e in cards] == ["working", "cancelled"]
        assert cards[0][2]["id"] == cards[1][2]["id"]
        # a reload draws the saved card: it says cancelled too
        saved = [r for r in c._room_history if r.meta]
        assert len(saved) == 1 and saved[0].meta["status"] == "cancelled"
        assert any("cancelled by the user" in e.text for e in c.transcript.entries)

    async def test_codex_can_summon_too(self, tmp_path):
        builder = MockAdapter([_ok("built by opus")])
        c, claude, codex, _ = _make_botference(
            claude_responses=[_ok("Claude says hi")],
            codex_responses=[_ok("Right.\nsummon: build the thing"), _ok("Done, open it.")],
            tmp_path=tmp_path,
        )
        ui = MetaUI()
        c._make_builder = lambda spec: builder  # type: ignore[method-assign]
        await c.handle_input("@codex go", ui)
        cards = [e for e in ui.agent_entries if e[2]["card"] == "report"]
        assert cards and cards[0][2]["summoned_by"] == "codex"
        assert ":codex:" in cards[0][2]["parent_stream_id"]
        assert len(codex.resume_calls) == 1

    async def test_an_in_chat_build_is_stamped(self, tmp_path):
        wrote = AdapterResponse(text="Here is the page.", tool_summaries=[ToolSummary(
            id="t1", name="Write",
            input_preview='{"file_path": "projects/p/artifacts/index.html"}',
        )])
        c, claude, codex, ui = _make_botference(
            claude_responses=[wrote], tmp_path=tmp_path,
        )
        await c.handle_input("@claude build it", ui)
        stamps = [t for sp, t in ui.room_entries
                  if sp == "system" and t.startswith(c.IN_CHAT_BUILD_STAMP)]
        assert len(stamps) == 1
        assert "index.html" in stamps[0]

    async def test_a_resumed_chat_counts_on_from_its_saved_cards(self, tmp_path):
        builder = MockAdapter([_ok("built once")])
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: build it", builder=builder,
        )
        await c.handle_input("@claude go", ui)
        payload = c._session_payload()
        # a fresh bridge process restores the chat and a second summon happens
        c2, claude2, codex2, _ = _make_botference(
            claude_responses=[_ok("summon: build more"), _ok("Open it.")], tmp_path=tmp_path,
        )
        c2._restore_from_payload(payload)
        c2._models_initialized = set()
        ui2 = MetaUI()
        c2._make_builder = lambda spec: MockAdapter([_ok("built twice")])  # type: ignore[method-assign]
        await c2.handle_input("@claude again", ui2)
        cards = [r for r in c2._room_history if r.meta and r.meta["card"] == "report"]
        assert len(cards) == 2, "the second run's card did not replace the first"
        assert cards[0].meta["id"] != cards[1].meta["id"]
        assert [r.meta["status"] for r in cards] == ["done", "done"]

    async def test_restore_keeps_the_agent_card(self, tmp_path):
        builder = MockAdapter([_ok("built")])
        c, claude, codex, ui, made = _bot_with_summon(
            tmp_path, summoner_reply="summon: build it", builder=builder,
        )
        await c.handle_input("@claude go", ui)
        payload = c._session_payload()
        cards = [e for e in payload["room_history"] if e.get("agent")]
        assert len(cards) == 1 and cards[0]["agent"]["status"] == "done"
        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        c2._restore_from_payload(payload)
        assert [r.meta["status"] for r in c2._room_history if r.meta] == ["done"]


# ── /parallel ─────────────────────────────────────────────


class TestParseParallel:
    def test_the_word_lifts_out_wherever_it_sits(self):
        for raw in ("/parallel what do you think?", "what do you think? /parallel",
                    "what do /parallel you think?"):
            p = parse_input(raw)
            assert p.kind is InputKind.MESSAGE
            assert p.parallel is True
            assert p.target == "@all"
            assert p.body == "what do you think?"

    def test_a_mention_is_overridden(self):
        p = parse_input("@claude /parallel compare these")
        assert p.parallel and p.target == "@all" and p.body == "compare these"

    def test_a_bare_parallel_is_an_empty_message(self):
        p = parse_input("/parallel")
        assert p.kind is InputKind.MESSAGE and p.parallel and p.body == ""

    def test_a_slash_command_stays_a_command(self):
        p = parse_input("/status /parallel")
        assert p.kind is InputKind.STATUS

    def test_ordinary_messages_are_not_parallel(self):
        assert parse_input("run this in /parallelism mode").parallel is False
        assert parse_input("hello").parallel is False


class GateAdapter(MockAdapter):
    """Waits at a gate so the test can prove both bots were in flight at once."""

    def __init__(self, responses, gate: asyncio.Event, arrived: list[str], name: str):
        super().__init__(responses)
        self._gate, self._arrived, self._name = gate, arrived, name

    async def send(self, prompt):
        self._arrived.append(self._name)
        if len(self._arrived) == 2:
            self._gate.set()
        await asyncio.wait_for(self._gate.wait(), timeout=2)
        return await super().send(prompt)

    async def resume(self, message):
        return await self.send(message)


class OneQuestionUI(MockUI):
    """Shows one write question at a time, as the terminal and web pages do:
    a second question arriving while one is open is an error, recorded."""

    def __init__(self):
        super().__init__()
        self.asked: list = []
        self.errors: list[str] = []
        self._open: asyncio.Future | None = None

    async def request_write_permission(self, request):
        if self._open is not None and not self._open.done():
            self.errors.append(f"{request.model} asked while a question was open")
            raise RuntimeError("Permission request already pending")
        self.asked.append(request)
        self._open = asyncio.get_running_loop().create_future()
        try:
            return await self._open
        finally:
            self._open = None

    def answer(self, value):
        self._open.set_result(value)

    async def wait_for_question(self, n):
        for _ in range(300):
            if len(self.asked) >= n and self._open is not None:
                return self.asked[n - 1]
            await asyncio.sleep(0.01)
        raise AssertionError(f"question {n} never came; errors: {self.errors}")


@pytest.mark.asyncio
class TestParallelTurn:
    async def test_both_bots_run_at_once_and_neither_sees_the_other(self, tmp_path):
        gate, arrived = asyncio.Event(), []
        claude = GateAdapter([_ok("Claude's take"), _ok("Claude again")], gate, arrived, "claude")
        codex = GateAdapter([_ok("Codex's take"), _ok("Codex again")], gate, arrived, "codex")
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c.claude, c.codex = claude, codex
        ui = MockUI()
        await c.handle_input("/parallel is this a good idea?", ui)

        assert sorted(arrived) == ["claude", "codex"]
        # neither prompt carried the other's reply
        assert "Codex's take" not in claude.send_calls[0]
        assert "Claude's take" not in codex.send_calls[0]
        # both replies are in the shared history
        speakers = [e.speaker for e in c.transcript.entries]
        assert speakers.count("claude") == 1 and speakers.count("codex") == 1
        # no bot-to-bot thread followed: one call each
        assert len(claude.send_calls) + len(claude.resume_calls) == 1
        assert len(codex.send_calls) + len(codex.resume_calls) == 1
        # the reader's echo says so
        user_echo = [t for sp, t in ui.room_entries if sp == "user"][0]
        assert user_echo.startswith("/parallel ")

        # on the NEXT turn each bot is shown the other's parallel reply
        gate.clear(); arrived.clear()
        await c.handle_input("/parallel and now?", ui)
        # (GateAdapter routes resume through send, so the second send is the resume)
        assert "Codex's take" in claude.send_calls[1]
        assert "Claude's take" in codex.send_calls[1]

    async def test_two_write_requests_at_once_wait_in_turn_and_each_answer_reaches_its_bot(self, tmp_path):
        project = tmp_path / "proj"
        project.mkdir()
        shared_a = (tmp_path / "shared-a").resolve()
        shared_b = (tmp_path / "shared-b").resolve()
        c, claude, codex, _ = _make_botference(
            claude_responses=[_ok(f'<write-access-request path="{shared_a}" reason="assets" />'),
                              _ok("Claude carried on")],
            codex_responses=[_ok(f'<write-access-request path="{shared_b}" reason="logs" />'),
                             _ok("Codex carried on")],
            tmp_path=project,
        )
        ui = OneQuestionUI()
        turn = asyncio.create_task(c.handle_input("/parallel tidy up", ui))
        first = await ui.wait_for_question(1)
        await asyncio.sleep(0.05)
        assert len(ui.asked) == 1, "the second question waits; it is not shown on top"
        ui.answer(True)
        second = await ui.wait_for_question(2)
        assert {first.model, second.model} == {"claude", "codex"}
        ui.answer(False)
        await asyncio.wait_for(turn, 5)
        approved = claude if first.model == "claude" else codex
        denied = codex if approved is claude else claude
        assert approved.resume_calls[-1].startswith("Write access to")
        assert "is now approved" in approved.resume_calls[-1]
        assert "was denied" in denied.resume_calls[-1]
        assert not ui.errors

    async def test_a_second_request_already_covered_by_the_first_answer_is_not_asked(self, tmp_path):
        project = tmp_path / "proj"
        project.mkdir()
        shared = (tmp_path / "shared").resolve()
        c, claude, codex, _ = _make_botference(
            claude_responses=[_ok(f'<write-access-request path="{shared}" reason="assets" />'),
                              _ok("Claude carried on")],
            codex_responses=[_ok(f'<write-access-request path="{shared}" reason="assets" />'),
                             _ok("Codex carried on")],
            tmp_path=project,
        )
        ui = OneQuestionUI()
        turn = asyncio.create_task(c.handle_input("/parallel tidy up", ui))
        await ui.wait_for_question(1)
        ui.answer(True)
        await asyncio.wait_for(turn, 5)
        assert len(ui.asked) == 1
        resumes = [claude.resume_calls[-1], codex.resume_calls[-1]]
        assert sum("is now approved" in r for r in resumes) == 1
        assert sum("is already available" in r for r in resumes) == 1

    async def test_a_bare_parallel_sends_nothing(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/parallel", ui)
        assert not claude.send_calls and not codex.send_calls
        assert any("/parallel" in t for sp, t in ui.room_entries if sp == "system")


# ── /fresh: the no-summary restart ────────────────────────


class TestParseFresh:
    def test_targets(self):
        for raw, target in (("/fresh @claude", "claude"), ("/fresh codex", "codex"),
                            ("/fresh @both", "both"), ("/fresh @all", "both")):
            p = parse_input(raw)
            assert p.kind is InputKind.FRESH and p.target == target

    def test_no_target_is_usage(self):
        p = parse_input("/fresh")
        assert p.kind is InputKind.FRESH and p.target == ""


@pytest.mark.asyncio
class TestFreshRestart:
    async def test_the_bot_forgets_the_chat_and_the_other_is_told(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("I refuse to discuss that."), _ok("Happy to: entry vehicles…")],
            codex_responses=[_ok("Codex says hi"), _ok("Codex again")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@all hypersonic glide vehicle entry dynamics", ui)
        assert "claude" in c._models_initialized
        await c.handle_input("/fresh @claude", ui)
        assert "claude" not in c._models_initialized
        assert claude.session_id == ""
        notes = [t for sp, t in ui.room_entries if sp == "system" and "clean memory" in t]
        assert len(notes) == 1
        # the next message starts a new session whose prompt carries no history
        await c.handle_input("@claude entry-vehicle guidance: what matters most?", ui)
        assert len(claude.send_calls) == 2
        fresh_prompt = claude.send_calls[1]
        assert "hypersonic glide vehicle" not in fresh_prompt
        assert "I refuse" not in fresh_prompt
        assert "was restarted with a clean memory" not in fresh_prompt
        assert "entry-vehicle guidance" in fresh_prompt
        # …while Codex keeps its memory and is told
        await c.handle_input("@codex and you?", ui)
        assert "was restarted with a clean memory" in codex.resume_calls[-1]

    async def test_both(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@all hello", ui)
        await c.handle_input("/fresh @both", ui)
        assert not c._models_initialized

    async def test_no_target_prints_usage(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/fresh", ui)
        assert any("Usage: /fresh" in t for sp, t in ui.room_entries if sp == "system")


# ── the model's own safety filter said no → fall back to Opus 5.6 ──


REFUSAL = ("API Error: Fable 5.1's safeguards flagged this message "
           "(https://www.anthropic.com/legal/aup). This sometimes happens with safe, "
           "normal conversations. Claude Code can't respond to this message with Fable 5.1.")


@pytest.mark.asyncio
class TestSafeguardFallback:
    async def test_a_refused_resume_switches_to_opus_5_6_and_retries(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("first turn fine"), _ok(REFUSAL), _ok("Entry vehicles: the answer.")],
            tmp_path=tmp_path,
        )
        claude.model = "claude-fable-5-1[1m]"
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@claude hypersonic glide vehicle entry dynamics?", ui)
        assert claude.model == "claude-opus-5-6"
        assert len(claude.resume_calls) == 2, "the message was retried once on the new model"
        assert "safeguards declined" in claude.resume_calls[1]
        assert "Entry vehicles: the answer." in [t for sp, t in ui.room_entries if sp == "claude"]
        notices = [t for sp, t in ui.room_entries if sp == "system" and "Switching this chat's Claude to claude-opus-5-6" in t]
        assert len(notices) == 1
        # saved with the chat
        assert c._session_payload()["claude"]["model"] == "claude-opus-5-6"

    async def test_a_refused_first_turn_is_retried_too(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[AdapterResponse(text=REFUSAL, exit_code=1), _ok("Fine on Opus.")],
            tmp_path=tmp_path,
        )
        claude.model = "claude-fable-5-1"
        await c.handle_input("@claude entry corridor design", ui)
        assert claude.model == "claude-opus-5-6"
        assert len(claude.send_calls) == 2
        assert "Fine on Opus." in [t for sp, t in ui.room_entries if sp == "claude"]

    async def test_the_list_runs_out(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok(REFUSAL), _ok(REFUSAL), _ok(REFUSAL), _ok(REFUSAL), _ok("never")],
            tmp_path=tmp_path,
        )
        claude.model = "claude-fable-5-1"
        await c.handle_input("@claude hello", ui)
        # fable → opus-5-6 → opus-5-5 → opus-5, then stop
        assert claude.model == "claude-opus-5"
        assert len(claude.send_calls) + len(claude.resume_calls) == 4
        assert any("every model on the fallback list" in t for sp, t in ui.room_entries if sp == "system")

    async def test_codex_and_ordinary_errors_are_left_alone(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("Error: something else broke")],
            codex_responses=[_ok(REFUSAL)],
            tmp_path=tmp_path,
        )
        claude.model = "claude-fable-5-1"
        await c.handle_input("@all hi", ui)
        assert claude.model == "claude-fable-5-1"
        assert len(claude.send_calls) == 1 and len(codex.send_calls) == 1


# ── hyphenated project verbs ──────────────────────────────


class TestProjectVerbAliases:
    def test_each_verb_is_the_project_command(self):
        cases = {
            "/new-project hypersonic space vehicles": "create hypersonic space vehicles",
            "/open-project lff": "open lff",
            "/assign-project abc lff": "assign abc lff",
            "/unfile-project": "unfile",
            "/clear-project": "clear",
            "/current-project": "current",
            "/project-contents lff": "contents lff",
            "/project-github lff": "github lff",
            "/archive-project lff": "archive lff",
            "/unarchive-project lff": "unarchive lff",
            "/delete-project lff": "delete lff",
            "/project-from-chat": "create-from-chat",
        }
        for raw, body in cases.items():
            p = parse_input(raw)
            assert p.kind is InputKind.PROJECT and p.body == body, raw

    def test_new_is_still_a_new_chat(self):
        assert parse_input("/new").kind is InputKind.NEW


@pytest.mark.asyncio
class TestProjectNoMatch:
    async def test_a_bare_title_that_matches_nothing_says_how_to_create(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project hypersonic space vehicles", ui)
        note = [t for sp, t in ui.room_entries if sp == "system"][-1]
        assert note.startswith("⚠ No project matched")
        assert "/new-project hypersonic space vehicles" in note


# ── ticks reach the bots; projects and sources stay in their lane ──


@pytest.mark.asyncio
class TestTicksReachTheBots:
    async def test_a_tick_flips_the_item_and_leaves_a_note(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("Plan:\n- [ ] Book the MRI\n- [ ] Ask about the meniscus"), _ok("Noted.")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude what next?", ui)
        assert c.record_tick("Book the MRI", True, ui) is True
        claude_entry = [e for e in c.transcript.entries if e.speaker == "claude"][-1]
        assert "- [x] Book the MRI" in claude_entry.text
        assert "- [ ] Ask about the meniscus" in claude_entry.text
        shown = [r for r in c._room_history if r.speaker == "claude"][-1]
        assert "- [x] Book the MRI" in shown.text
        assert c.transcript.entries[-1].text == "[User ticked: Book the MRI]"
        # the next turn carries both the flipped list and the note
        await c.handle_input("@claude go on", ui)
        assert "[User ticked: Book the MRI]" in claude.resume_calls[-1]
        # untick works, and an unknown item is a no-op
        assert c.record_tick("Book the MRI", False, ui) is True
        assert any("- [ ] Book the MRI" in e.text for e in c.transcript.entries if e.speaker == "claude")
        assert not any("- [x] Book the MRI" in e.text for e in c.transcript.entries)
        assert c.record_tick("Something never listed", True, ui) is False
        # the page sends the item as first written; a bot's re-issue may differ
        # in case, spacing and a trailing full stop — still the same item
        assert c.record_tick("  book the  MRI. ", True, ui) is True


@pytest.mark.asyncio
class TestProjectCreationLeavesEstablishedChats:
    async def test_a_fresh_chat_is_filed_an_established_one_is_not(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        (tmp_path / "projects").mkdir(exist_ok=True)
        await c.handle_input("/new-project Fresh Thing", ui)
        assert c.session_project_id == "fresh-thing"
        c2, claude2, codex2, ui2 = _make_botference(tmp_path=tmp_path)
        await c2.handle_input("@claude my knee hurts", ui2)
        await c2.handle_input("/new-project Rocket Landing", ui2)
        assert c2.session_project_id == ""
        assert c2.active_project_id == ""
        note = [t for sp, t in ui2.room_entries if sp == "system"][-1]
        assert "stays where it is" in note and "/assign-project rocket-landing" in note


@pytest.mark.asyncio
class TestVerificationSourcesStayInLane:
    async def test_project_files_count_only_when_the_room_touched_them(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        (tmp_path / "projects").mkdir(exist_ok=True)
        await c.handle_input("/new-project Pdg", ui)
        root = tmp_path / "projects" / "pdg"
        (root / "notes.md").write_text("Açıkmeşe lossless convexification notes")
        # PROJECT.md as written by botference is a template — never a source
        assert c._is_template_project_file(root / "PROJECT.md")
        assert not c._is_template_project_file(root / "notes.md")
        # the room has not mentioned the project: nothing from it is a source
        await c.handle_input("@claude how is my knee?", ui)
        assert "Project Pdg" not in c._verification_sources()
        # …until it does
        await c.handle_input("@claude look at notes.md in the pdg folder", ui)
        (root / "TASKS.md").write_text("- [x] Reproduce Fig 5 with quantitative checks\n- [ ] Explain the fuel bias\n")
        src = c._verification_sources()
        assert "Project Pdg" in src and "notes.md" in src
        # the bots' own bookkeeping is never evidence
        assert "PROJECT.md" not in src and "TASKS.md" not in src


# ── short titles ──────────────────────────────────────────


class TestShortTitles:
    def test_the_models_answer_is_cleaned(self):
        from botference import _clean_auto_title, _short_fallback_title
        assert _clean_auto_title('"Powered Descent Reproduction."') == "Powered Descent Reproduction"
        assert _clean_auto_title("Title: Knee Injury Plan\n") == "Knee Injury Plan"
        assert _clean_auto_title("one two three four five six") == "one two three four"
        assert _clean_auto_title("") == ""
        assert _short_fallback_title("@all This is a research paper from NASA JPL that sits") == "This is a research paper…"
        assert _short_fallback_title("hello there") == "hello there"


@pytest.mark.asyncio
class TestTitlePrecedence:
    async def test_custom_then_auto_then_first_words(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude I was climbing the other day and my knee popped badly", ui)
        assert c._session_title() == "I was climbing the other…"
        assert ui.statuses[-1].title == "I was climbing the other…"
        c.auto_title = "Knee Injury"
        assert c._session_title() == "Knee Injury"
        assert c._session_payload()["auto_title"] == "Knee Injury"
        c.custom_title = "left knee"
        assert c._session_title() == "left knee"
        # a mock adapter never spawns the model
        assert c._auto_title_wanted() is False

    async def test_rename_auto_asks_the_model(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude hello there", ui)
        asked = []
        async def fake(prompt):
            asked.append(prompt); return " Hello Chat \n"
        c._generate_auto_title = fake  # type: ignore[method-assign]
        await c.handle_input("/rename auto", ui)
        assert asked and "hello there" in asked[0] and "Claude says hi" in asked[0]
        assert c.auto_title == "Hello Chat"
        assert c._session_title() == "Hello Chat"
        assert any("Session renamed to: Hello Chat" in t for sp, t in ui.room_entries if sp == "system")
        # restored with the chat
        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        c2._restore_from_payload(c._session_payload())
        assert c2._session_title() == "Hello Chat"



# ── network hosts: defaults, grants, and taking one away ──


class TestHostAllowlist:
    def test_defaults_include_the_planetary_archives_and_can_be_switched_off(self, tmp_path, monkeypatch):
        import cli_adapters as ca
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        monkeypatch.delenv("BOTFERENCE_PLAN_ALLOWED_HOSTS", raising=False)
        hosts = ca._plan_allowed_hosts()
        assert "hirise-pds.lpl.arizona.edu" in hosts and "images-api.nasa.gov" in hosts
        granted, blocked = ca.remove_network_host("hirise-pds.lpl.arizona.edu")
        assert blocked == ["hirise-pds.lpl.arizona.edu"] and granted == []
        assert "hirise-pds.lpl.arizona.edu" not in ca._plan_allowed_hosts()
        assert "planetarymaps.usgs.gov" in ca._plan_allowed_hosts(), "only the named one goes"
        ca.add_granted_network_host("hirise-pds.lpl.arizona.edu")
        assert ca.blocked_network_hosts() == []
        assert "hirise-pds.lpl.arizona.edu" in ca._plan_allowed_hosts()
        ca.add_granted_network_host("example.org")
        assert "example.org" in ca._plan_allowed_hosts()
        ca.remove_network_host("example.org")
        assert "example.org" not in ca._plan_allowed_hosts()


@pytest.mark.asyncio
class TestAllowHostRemove:
    async def test_the_command_takes_a_default_away(self, tmp_path, monkeypatch):
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        monkeypatch.delenv("BOTFERENCE_PLAN_ALLOW_NETWORK", raising=False)
        monkeypatch.setenv("BOTFERENCE_PLAN_NETWORK", "allowlist")
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/allow-host remove planetarymaps.usgs.gov", ui)
        note = [t for sp, t in ui.room_entries if sp == "system"][-1]
        assert note.startswith("Took planetarymaps.usgs.gov away")
        import cli_adapters as ca
        assert "planetarymaps.usgs.gov" not in ca._plan_allowed_hosts()
        await c.handle_input("/allow-host", ui)
        assert "Defaults switched off here: planetarymaps.usgs.gov" in [t for sp, t in ui.room_entries if sp == "system"][-1]


# ── both bots' summons in one round run together ──────────


def _two_summoners(tmp_path, *, claude, codex, hold=None):
    """A controller whose agents are fakes: each notes who summoned it and
    when it started and ended, and (with *hold* an asyncio.Event) waits until
    it is set. Returns (controller, ui, log)."""
    c, cl, cx, _ = _make_botference(
        claude_responses=[_ok(t) for t in claude],
        codex_responses=[_ok(t) for t in codex],
        tmp_path=tmp_path,
    )
    ui = MetaUI()
    log = {"events": [], "live": 0, "peak": 0, "parents": {}, "siblings": {},
           "speakers_at_first_start": None, "cancelled": 0, "claude": cl, "codex": cx}

    async def fake_run_summon(brief, summoner, parent_stream_id, ui_, *, siblings=None):
        if log["speakers_at_first_start"] is None:
            log["speakers_at_first_start"] = [
                e.speaker for e in c.transcript.entries if e.speaker in ("claude", "codex")]
        log["events"].append(("start", brief))
        log["parents"][brief] = (summoner, parent_stream_id)
        log["siblings"][brief] = list(siblings or [])
        log["live"] += 1
        log["peak"] = max(log["peak"], log["live"])
        try:
            if hold is not None:
                await hold(log)
            else:
                await asyncio.sleep(0.02)
        except asyncio.CancelledError:
            log["cancelled"] += 1
            raise
        finally:
            log["live"] -= 1
        log["events"].append(("end", brief))
        return (f"label-{brief}", "done")

    c._run_summon = fake_run_summon  # type: ignore[method-assign]
    return c, ui, log


def _all_started_before_any_end(log, n):
    kinds = [k for k, _ in log["events"]]
    return kinds[:n] == ["start"] * n and "end" not in kinds[:n]


def _barrier(n):
    """Every agent waits until n have started: only true overlap gets through."""
    async def hold(log):
        for _ in range(200):
            if sum(1 for k, _ in log["events"] if k == "start") >= n:
                return
            await asyncio.sleep(0.01)
        raise AssertionError(f"only {log['peak']} of {n} agents ever ran together")
    return hold


CLAUDE_TWO = "Plan: all four at once.\nsummon: [ui] page one\nsummon: [ui] page two\n"
CODEX_TWO = "Agreed.\nsummon: [logic] parser one\nsummon: [logic] parser two\n"


@pytest.mark.asyncio
class TestBothBotsSummonTogether:
    async def test_all_turn_both_replies_first_then_all_four_at_once(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "claude done"], codex=[CODEX_TWO, "codex done"],
            hold=_barrier(4))
        await c.handle_input("@all go", ui)
        assert log["peak"] == 4
        assert _all_started_before_any_end(log, 4), log["events"]
        # both replies were already in the transcript when the first agent started
        assert log["speakers_at_first_start"] == ["claude", "codex"]
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert ("[Claude and Codex are running 4 build agents at the same time: "
                "2 from Claude, 2 from Codex.]") in notes

    async def test_each_agent_nests_under_its_own_summoners_reply(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"], codex=[CODEX_TWO, "y"], hold=_barrier(4))
        await c.handle_input("@all go", ui)
        who = {b: s for b, (s, _) in log["parents"].items()}
        assert who == {"[ui] page one": "claude", "[ui] page two": "claude",
                       "[logic] parser one": "codex", "[logic] parser two": "codex"}
        # every agent is told about all three others, the other bot's included
        assert len(log["siblings"]["[ui] page one"]) == 4

    async def test_each_bot_is_woken_once_with_only_its_own_reports(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "claude done"], codex=[CODEX_TWO, "codex done"])
        await c.handle_input("@all go", ui)
        cl, cx = log["claude"], log["codex"]
        assert len(cl.resume_calls) == 1 and len(cx.resume_calls) == 1
        assert "label-[ui] page one" in cl.resume_calls[0]
        assert "label-[logic]" not in cl.resume_calls[0]
        assert "label-[logic] parser one" in cx.resume_calls[0]
        # (the shared room history carries Claude's nudge too; Codex's own is
        # the one that names Codex and lists only Codex's agents)
        own = cx.resume_calls[0].split("[The 2 build agents Codex summoned")[1].split("Otherwise tell the user")[0]
        assert "label-[ui]" not in own and "Codex, check what each made" in own
        assert "2 build agents Claude summoned" in cl.resume_calls[0]
        assert "2 build agents Codex summoned" in cx.resume_calls[0]

    async def test_one_shared_width_not_a_full_budget_each(self, tmp_path, monkeypatch):
        monkeypatch.setattr(summon, "SUMMON_BUDGET", 3)
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"], codex=[CODEX_TWO, "y"])
        await c.handle_input("@all go", ui)
        assert log["peak"] == 3, log["peak"]
        assert sum(1 for k, _ in log["events"] if k == "start") == 4, "every brief ran"
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("4 build agents 3 at a time: 2 from Claude, 2 from Codex" in t for t in notes)

    async def test_three_each_fits_the_default_six_at_once(self, tmp_path):
        three = lambda tag: "".join(f"summon: [{tag}] job {i}\n" for i in range(3))
        c, ui, log = _two_summoners(
            tmp_path, claude=[three("ui"), "x"], codex=[three("logic"), "y"],
            hold=_barrier(6))
        await c.handle_input("@all go", ui)
        assert log["peak"] == 6

    async def test_parallel_turn_runs_both_sets_together(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"], codex=[CODEX_TWO, "y"], hold=_barrier(4))
        await c.handle_input("/parallel go", ui)
        assert log["peak"] == 4
        assert _all_started_before_any_end(log, 4)

    async def test_only_one_bot_summons_in_all_it_still_waits_for_the_partner_reply(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"], codex=["No briefs from me."])
        await c.handle_input("@all go", ui)
        assert log["speakers_at_first_start"] == ["claude", "codex"]
        assert len(log["claude"].resume_calls) == 1 and not log["codex"].resume_calls
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert "[Claude is running 2 build agents at the same time, one per brief.]" in notes

    async def test_a_single_addressed_bot_is_as_before(self, tmp_path):
        c, ui, log = _two_summoners(tmp_path, claude=[CLAUDE_TWO, "x"], codex=[])
        await c.handle_input("@claude go", ui)
        assert log["speakers_at_first_start"] == ["claude"]
        assert not log["codex"].send_calls
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert "[Claude is running 2 build agents at the same time, one per brief.]" in notes

    async def test_a_wake_round_where_both_summon_again_runs_those_together_too(self, tmp_path):
        c, ui, log = _two_summoners(
            tmp_path,
            claude=[CLAUDE_TWO, "Fix.\nsummon: fix A\nsummon: fix B\n", "end"],
            codex=[CODEX_TWO, "Fix.\nsummon: fix C\nsummon: fix D\n", "end"])
        await c.handle_input("@all go", ui)
        events = log["events"]
        second = [b for k, b in events if k == "start" and b.startswith("fix")]
        assert sorted(second) == ["fix A", "fix B", "fix C", "fix D"]
        first_fix = next(i for i, (k, b) in enumerate(events) if b.startswith("fix"))
        # all four fixes started before any fix ended
        fix_kinds = [k for k, b in events[first_fix:] if b.startswith("fix")]
        assert fix_kinds[:4] == ["start"] * 4
        assert len(log["claude"].resume_calls) == 2 and len(log["codex"].resume_calls) == 2

    async def test_caps_stay_per_bot(self, tmp_path, monkeypatch):
        monkeypatch.setattr(summon, "SUMMON_TURN_CAP", 3)
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"],
            codex=["summon: a\nsummon: b\nsummon: c\nsummon: d\n"])
        await c.handle_input("@all go", ui)
        started = [b for k, b in log["events"] if k == "start"]
        assert sorted(started) == ["[ui] page one", "[ui] page two"], "Codex's four are over its cap"
        assert c._summons == {"claude": 2}
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("Codex asked for 4 more build agents" in t and "Stopping here" in t for t in notes)
        # Claude alone: the note is the single-bot one
        assert "[Claude is running 2 build agents at the same time, one per brief.]" in notes

    async def test_rounds_limit_is_unchanged(self, tmp_path):
        again = "summon: [ui] again\n"
        c, ui, log = _two_summoners(
            tmp_path, claude=[again] * 12, codex=[again] * 12)
        await c.handle_input("@all go", ui)
        starts = [b for k, b in log["events"] if k == "start"]
        assert len(starts) == 2 * summon.SUMMON_ROUNDS
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert sum("Stopping here so the user can look" in t for t in notes) == 2

    async def test_cancel_reaches_every_running_agent(self, tmp_path):
        async def hang(log):
            await asyncio.Event().wait()
        c, ui, log = _two_summoners(
            tmp_path, claude=[CLAUDE_TWO, "x"], codex=[CODEX_TWO, "y"], hold=hang)
        turn = asyncio.create_task(c.handle_input("@all go", ui))
        for _ in range(300):
            if log["live"] == 4:
                break
            await asyncio.sleep(0.01)
        assert log["live"] == 4
        turn.cancel()
        with pytest.raises(asyncio.CancelledError):
            await turn
        assert log["cancelled"] == 4 and log["live"] == 0


# ── a long job in an ordinary chat (no build thread) ──────


def _footer(nxt: str, status: str = "continuing") -> str:
    return "\n\n" + json.dumps({"status": status, "next": nxt, "summary": "s"})


@pytest.mark.asyncio
class TestLongJobInAnOrdinaryChat:
    async def test_reply_summon_together_wake_summon_again_hand_over_done(self, tmp_path):
        # one message: both bots summon (together), both are woken, Claude
        # summons a fix, is woken again and hands the floor to Codex, who
        # checks it and gives the floor back — all in an ordinary chat
        c, ui, log = _two_summoners(
            tmp_path,
            claude=["Splitting it.\nsummon: [ui] page one\n",
                    "Page is up; the header is wrong.\nsummon: [ui] fix header\n",
                    "Fixed." + _footer("@codex")],
            codex=["Taking the parser.\nsummon: [logic] parser one\n",
                   "Parser done." + _footer(""),
                   "Checked the page against the brief: done." + _footer("@user")],
            hold=_barrier(2))
        await c.handle_input("@all build the site", ui)

        starts = [b for k, b in log["events"] if k == "start"]
        assert starts == ["[ui] page one", "[logic] parser one", "[ui] fix header"]
        assert _all_started_before_any_end(log, 2), "both bots' agents ran together"
        speakers = [e.speaker for e in c.transcript.entries if e.speaker in ("claude", "codex")]
        assert speakers == ["claude", "codex", "claude", "codex", "claude", "codex"]
        notes = [t for sp, t in ui.room_entries if sp == "system"]
        assert not any("limit" in t or "Stopping here" in t for t in notes)
        assert not hasattr(c, "_build")
