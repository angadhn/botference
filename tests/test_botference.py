"""
Tests for botference.py — controller logic for botference mode.

Tests the deterministic parsing, routing, transcript management,
room footer parsing, and Botference.handle_input dispatch with
mock adapters and UI.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import sys
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional
from unittest.mock import AsyncMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "core"))

from cli_adapters import AdapterResponse, ToolSummary
from botference import (
    AUTO_RELAY_THRESHOLD_PCT,
    AutoRouter,
    Botference,
    InputKind,
    ParsedInput,
    RoomFooter,
    Transcript,
    VERIFICATION_BADGE,
    _FREE_FORM_EXTENSION_TURNS,
    _FREE_FORM_MAX_BOT_TURNS,
    _visual_artifacts_from_tool_summaries,
    _visual_verification_warning,
    free_form_next_target,
    parse_input,
)
from ui_types import ProjectPanelState, RoomMode, StatusSnapshot
from paths import BotferencePaths
from project_store import ProjectStore
from render_blocks import parse_render_blocks


# ── parse_input ───────────────────────────────────────────


class TestParseInput:
    def test_at_claude_message(self):
        p = parse_input("@claude What do you think?")
        assert p.kind is InputKind.MESSAGE
        assert p.target == "@claude"
        assert p.body == "What do you think?"

    def test_at_codex_message(self):
        p = parse_input("@codex Review this file")
        assert p.kind is InputKind.MESSAGE
        assert p.target == "@codex"
        assert p.body == "Review this file"

    def test_at_all_message(self):
        p = parse_input("@all Here's the plan context")
        assert p.kind is InputKind.MESSAGE
        assert p.target == "@all"
        assert p.body == "Here's the plan context"

    def test_mention_case_insensitive(self):
        p = parse_input("@Claude Hello")
        assert p.target == "@claude"

    def test_plain_text_no_target(self):
        p = parse_input("Just a plain message")
        assert p.kind is InputKind.MESSAGE
        assert p.target == ""
        assert p.body == "Just a plain message"

    def test_empty_string(self):
        p = parse_input("")
        assert p.kind is InputKind.MESSAGE
        assert p.body == ""

    def test_whitespace_only(self):
        p = parse_input("   ")
        assert p.kind is InputKind.MESSAGE
        assert p.body == ""

    def test_slash_caucus_retired(self):
        # /caucus is no longer a command; unknown slashes pass through
        # as plain messages.
        p = parse_input("/caucus Should we use microservices?")
        assert p.kind is InputKind.MESSAGE

    def test_slash_lead(self):
        p = parse_input("/lead @claude")
        assert p.kind is InputKind.LEAD
        assert p.body == "@claude"

    def test_slash_draft(self):
        p = parse_input("/draft")
        assert p.kind is InputKind.DRAFT
        assert p.body == ""

    def test_slash_draft_with_rounds(self):
        p = parse_input("/draft 2")
        assert p.kind is InputKind.DRAFT
        assert p.body == "2"

    def test_slash_finalize(self):
        p = parse_input("/finalize")
        assert p.kind is InputKind.FINALIZE

    def test_slash_resume(self):
        p = parse_input("/resume latest")
        assert p.kind is InputKind.RESUME
        assert p.body == "latest"

    def test_slash_projects(self):
        p = parse_input("/projects")
        assert p.kind is InputKind.PROJECTS

    def test_slash_project_open(self):
        p = parse_input("/project open spaceship-engineering")
        assert p.kind is InputKind.PROJECT
        assert p.body == "open spaceship-engineering"

    def test_slash_project_create(self):
        p = parse_input("/project create Space Data Centers")
        assert p.kind is InputKind.PROJECT
        assert p.body == "create Space Data Centers"

    def test_slash_project_create_from_chat(self):
        p = parse_input("/project create-from-chat")
        assert p.kind is InputKind.PROJECT
        assert p.body == "create-from-chat"

    def test_slash_rename(self):
        p = parse_input("/rename useful plan")
        assert p.kind is InputKind.RENAME
        assert p.body == "useful plan"

    def test_slash_permissions(self):
        p = parse_input("/permissions")
        assert p.kind is InputKind.PERMISSIONS

    def test_slash_status(self):
        p = parse_input("/status")
        assert p.kind is InputKind.STATUS

    def test_slash_quit(self):
        p = parse_input("/quit")
        assert p.kind is InputKind.QUIT

    def test_slash_compact_targets_claude_harness(self):
        p = parse_input("/compact @claude keep the plan summary")
        assert p.kind is InputKind.HARNESS_COMMAND
        assert p.target == "claude"
        assert p.body == "/compact keep the plan summary"

    def test_slash_goal_targets_claude_harness(self):
        p = parse_input("/goal @claude make launch faster")
        assert p.kind is InputKind.HARNESS_COMMAND
        assert p.target == "claude"
        assert p.body == "/goal make launch faster"

    def test_slash_goal_without_target_keeps_usage_context(self):
        p = parse_input("/goal make launch faster")
        assert p.kind is InputKind.HARNESS_COMMAND
        assert p.target == ""
        assert p.body == "/goal make launch faster"

    def test_unknown_slash_becomes_message(self):
        p = parse_input("/unknown command")
        assert p.kind is InputKind.MESSAGE
        assert p.body == "/unknown command"

    def test_at_mention_with_no_body(self):
        p = parse_input("@claude")
        assert p.kind is InputKind.MESSAGE
        assert p.target == "@claude"
        assert p.body == ""


# ── AutoRouter ────────────────────────────────────────────


class TestAutoRouter:
    def test_first_plain_text_routes_to_all(self):
        r = AutoRouter()
        p = ParsedInput(kind=InputKind.MESSAGE, body="hello")
        assert r.resolve(p) == "@all"

    def test_stays_all_after_all(self):
        r = AutoRouter()
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="1"))
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="2"))
        assert route == "@all"

    def test_explicit_at_all_stays_all(self):
        r = AutoRouter()
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="1",
                               target="@all"))
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="2"))
        assert route == "@all"

    def test_directed_mention_changes_route(self):
        r = AutoRouter()
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="1"))  # @all
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="2",
                               target="@claude"))
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="3"))
        assert route == "@claude"

    def test_directed_mention_on_first_turn(self):
        r = AutoRouter()
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="hi",
                                       target="@codex"))
        assert route == "@codex"

    def test_switching_from_claude_to_codex(self):
        r = AutoRouter()
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="1",
                               target="@claude"))
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="2",
                               target="@codex"))
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="3"))
        assert route == "@codex"

    def test_at_all_resets_after_directed(self):
        r = AutoRouter()
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="1",
                               target="@claude"))
        r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="2",
                               target="@all"))
        route = r.resolve(ParsedInput(kind=InputKind.MESSAGE, body="3"))
        assert route == "@all"


# ── Transcript ────────────────────────────────────────────


class TestTranscript:
    def test_add_increments_counter(self):
        t = Transcript()
        r0 = t.add("user", "hello")
        r1 = t.add("claude", "hi back")
        assert r0.turn_index == 0
        assert r1.turn_index == 1
        assert len(t.entries) == 2

    def test_context_since_no_unseen(self):
        t = Transcript()
        t.add("user", "hello")
        t.add("claude", "hi")
        t.mark_seen("claude")
        ctx = t.context_since("claude", "next question")
        # Should contain user message but no "Room update"
        assert "[User says:]" in ctx
        assert "next question" in ctx

    def test_context_since_with_unseen_entries(self):
        t = Transcript()
        t.add("user", "hello both")
        t.add("claude", "I'll start")
        t.mark_seen("claude")
        t.add("codex", "Good idea")
        t.add("user", "what next?")
        ctx = t.context_since("claude", "continue please")
        assert "[Room update since your last response]" in ctx
        assert "Good idea" in ctx
        assert "what next?" in ctx
        assert "[User says:]" in ctx
        assert "continue please" in ctx

    def test_context_since_excludes_own_entries(self):
        t = Transcript()
        t.add("claude", "I said something")
        t.mark_seen("claude")
        t.add("claude", "I said more")  # this shouldn't appear
        ctx = t.context_since("claude", "user msg")
        assert "I said more" not in ctx

    def test_context_since_includes_tool_summaries(self):
        t = Transcript()
        tools = [ToolSummary(
            id="t1", name="read_file",
            input_preview="src/main.py",
            output_preview="142 lines",
        )]
        t.add("codex", "Let me check", tools)
        ctx = t.context_since("claude", "and?")
        assert "read_file" in ctx
        assert "142 lines" in ctx

    def test_context_since_never_seen(self):
        """Model that has never been marked seen gets all entries."""
        t = Transcript()
        t.add("user", "first")
        t.add("claude", "response")
        ctx = t.context_since("codex", "hi")
        assert "first" in ctx
        assert "response" in ctx

    def test_mark_seen_updates_correctly(self):
        t = Transcript()
        t.add("user", "ALPHA_MSG")
        t.mark_seen("claude")
        t.add("user", "BRAVO_MSG")
        t.add("user", "CHARLIE_MSG")
        t.mark_seen("claude")
        t.add("user", "DELTA_MSG")
        ctx = t.context_since("claude", "")
        assert "ALPHA_MSG" not in ctx
        assert "BRAVO_MSG" not in ctx
        assert "CHARLIE_MSG" not in ctx
        assert "DELTA_MSG" in ctx


# ── Footer stripping ──────────────────────────────────────


class TestStripFooter:
    def test_strip_footer_fenced(self):
        text = (
            "Main content here.\n\n"
            '```json\n'
            '{"status": "continuing", "next": "@codex", '
            '"summary": "test"}\n'
            '```'
        )
        stripped = RoomFooter.strip_footer(text)
        assert "Main content here." in stripped
        assert '"status"' not in stripped

    def test_strip_footer_raw(self):
        text = (
            "Analysis complete.\n"
            '{"status": "converged", "next": "@user", "summary": "done"}'
        )
        stripped = RoomFooter.strip_footer(text)
        assert "Analysis complete." in stripped
        assert '"status"' not in stripped

    def test_strip_footer_no_footer(self):
        text = "No footer here."
        assert RoomFooter.strip_footer(text) == text

    def test_strip_legacy_caucus_footer(self):
        # Old transcripts may still carry pre-retirement caucus footers;
        # they don't parse as room footers but must still strip.
        text = (
            "Analysis complete.\n"
            '{"status": "no_objection", "handoff_to": "user", '
            '"writer_vote": "claude", "summary": "done"}'
        )
        assert RoomFooter.parse(text) is None
        stripped = RoomFooter.strip_footer(text)
        assert "Analysis complete." in stripped
        assert '"status"' not in stripped


# ── Mock adapters/UI for Botference tests ────────────────────


class MockAdapter:
    """Minimal mock for ClaudeAdapter / CodexAdapter."""

    def __init__(self, responses: Optional[list[AdapterResponse]] = None):
        self._responses = list(responses or [])
        self._call_idx = 0
        self.session_id = ""
        self.thread_id = ""
        self.model = "mock-model"
        self.tools = ["Read"]
        self.effort = ""
        self.cwd = ""
        self.add_dirs: list[str] = []
        self.settings: dict | None = None
        self.sandbox = "read-only"
        self.send_calls: list[str] = []
        self.resume_calls: list[str] = []
        self._cumulative_input = 0

    def _next(self) -> AdapterResponse:
        if self._call_idx < len(self._responses):
            r = self._responses[self._call_idx]
            self._call_idx += 1
            return r
        return AdapterResponse(text="(no more mock responses)")

    async def send(self, prompt: str) -> AdapterResponse:
        self.send_calls.append(prompt)
        self.session_id = "mock-session"
        self.thread_id = "mock-thread"
        return self._next()

    async def resume(self, message: str) -> AdapterResponse:
        self.resume_calls.append(message)
        return self._next()

    def context_percent(self, resp=None) -> float:
        return 10.0

    def context_tokens(self, resp=None) -> int:
        return 0


class SideEffectAdapter(MockAdapter):
    def __init__(self, responses: Optional[list[AdapterResponse]], side_effect):
        super().__init__(responses)
        self._side_effect = side_effect

    async def send(self, prompt: str) -> AdapterResponse:
        self._side_effect()
        return await super().send(prompt)

    async def resume(self, message: str) -> AdapterResponse:
        self._side_effect()
        return await super().resume(message)


class NativeCommandAdapter(MockAdapter):
    def __init__(self, responses: Optional[list[AdapterResponse]] = None):
        super().__init__(responses or [_ok("native command sent")])
        self.native_commands: list[str] = []

    async def run_harness_command(self, command: str) -> AdapterResponse:
        self.native_commands.append(command)
        self.session_id = "native-claude-session"
        return self._next()


@dataclass
class MockUI:
    """Collects all UI calls for assertions."""
    room_entries: list[tuple[str, str]] = field(default_factory=list)
    room_blocks: list[list[dict] | None] = field(default_factory=list)
    statuses: list[StatusSnapshot] = field(default_factory=list)
    project_states: list[ProjectPanelState] = field(default_factory=list)
    modes: list[RoomMode] = field(default_factory=list)
    permission_responses: list[bool] = field(default_factory=list)
    permission_requests: list[object] = field(default_factory=list)
    choice_requests: list[tuple[str, list[str]]] = field(default_factory=list)
    choice_responses: list[Optional[int]] = field(default_factory=list)

    def add_room_entry(
        self, speaker: str, text: str, blocks: list[dict] | None = None,
    ) -> None:
        self.room_entries.append((speaker, text))
        self.room_blocks.append(blocks)

    def set_status(self, status: StatusSnapshot) -> None:
        self.statuses.append(status)

    def set_projects(self, state: ProjectPanelState) -> None:
        self.project_states.append(state)

    def set_mode(self, mode: RoomMode) -> None:
        self.modes.append(mode)

    def clear_panes(self) -> None:
        self.room_entries.clear()
        self.room_blocks.clear()

    async def request_write_permission(self, request) -> bool:
        self.permission_requests.append(request)
        if self.permission_responses:
            return self.permission_responses.pop(0)
        return False

    async def request_choice(self, prompt: str, options: list[str]):
        self.choice_requests.append((prompt, list(options)))
        if self.choice_responses:
            return self.choice_responses.pop(0)
        return None


def _ok(text: str = "OK", **kw) -> AdapterResponse:
    return AdapterResponse(text=text, **kw)


def _make_botference(
    claude_responses: list[AdapterResponse] | None = None,
    codex_responses: list[AdapterResponse] | None = None,
    tmp_path: Path | None = None,
) -> tuple[Botference, MockAdapter, MockAdapter, MockUI]:
    claude = MockAdapter(claude_responses or [_ok("Claude says hi")])
    codex = MockAdapter(codex_responses or [_ok("Codex says hi")])
    ui = MockUI()
    kwargs = {}
    if tmp_path is not None:
        work_dir = tmp_path / "work"
        work_dir.mkdir(exist_ok=True)
        # Sessions persist lazily now, so tests that seed session files
        # directly need the directory to exist up front.
        (work_dir / "sessions").mkdir(exist_ok=True)
        archive_dir = tmp_path / "archive"
        archive_dir.mkdir(exist_ok=True)
        repo_root = Path(__file__).resolve().parent.parent
        kwargs["paths"] = BotferencePaths(
            botference_home=repo_root,
            project_root=tmp_path,
            project_dir=tmp_path,
            work_dir=work_dir,
            build_dir=tmp_path,
            archive_dir=archive_dir,
        )
    c = Botference(
        claude=claude, codex=codex,
        system_prompt="Plan an app", task="Build a thing",
        **kwargs,
    )
    return c, claude, codex, ui


# ── Botference.handle_input ──────────────────────────────────


@pytest.mark.asyncio
class TestBotferenceQuit:
    async def test_quit_sets_flag(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/quit", ui)
        assert c.quit_requested is True
        assert any("Exiting" in t for _, t in ui.room_entries)


class SteerableAdapter(MockAdapter):
    """MockAdapter with steering support (like the real ClaudeAdapter)."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.steer_calls: list[str] = []
        self.steer_ok = True

    def steer(self, text: str) -> bool:
        if not self.steer_ok:
            return False
        self.steer_calls.append(text)
        return True


@pytest.mark.asyncio
class TestSteering:
    def _council(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        steerable = SteerableAdapter([_ok("hi")])
        c.claude = steerable
        return c, steerable, ui

    async def test_no_active_turn_falls_through(self, tmp_path):
        c, steerable, ui = self._council(tmp_path)
        assert c.steer_active("hello", ui) == ""
        assert steerable.steer_calls == []

    async def test_plain_message_steers_active_claude(self, tmp_path):
        c, steerable, ui = self._council(tmp_path)
        c._active_steer_model = "claude"
        assert c.steer_active("also check the tests", ui) == "claude"
        assert steerable.steer_calls == [
            "[User interjects mid-turn:]\nalso check the tests"
        ]
        user_entries = [e for e in c.transcript.entries if e.speaker == "user"]
        assert user_entries[-1].text == "also check the tests"
        assert ("user", "(↪@claude) also check the tests") in ui.room_entries

    async def test_explicit_target_match_steers(self, tmp_path):
        c, steerable, ui = self._council(tmp_path)
        c._active_steer_model = "claude"
        assert c.steer_active("@claude ship it", ui) == "claude"
        assert steerable.steer_calls == ["[User interjects mid-turn:]\nship it"]

    async def test_other_target_and_commands_fall_through(self, tmp_path):
        c, steerable, ui = self._council(tmp_path)
        c._active_steer_model = "claude"
        assert c.steer_active("@codex what do you think?", ui) == ""
        assert c.steer_active("@all everyone stop", ui) == ""
        assert c.steer_active("/status", ui) == ""
        assert c.steer_active("", ui) == ""
        assert steerable.steer_calls == []
        assert not [e for e in c.transcript.entries if e.speaker == "user"]

    async def test_codex_turns_are_not_steerable(self, tmp_path):
        # Production CodexAdapter has no steer() — exec mode reads the
        # prompt once at launch. MockAdapter mirrors that.
        c, _, ui = self._council(tmp_path)
        c._active_steer_model = "codex"
        assert c.steer_active("hello", ui) == ""

    async def test_transport_refusal_falls_through_cleanly(self, tmp_path):
        c, steerable, ui = self._council(tmp_path)
        c._active_steer_model = "claude"
        steerable.steer_ok = False
        assert c.steer_active("hello", ui) == ""
        # Nothing recorded — the message takes the queued-turn path.
        assert not [e for e in c.transcript.entries if e.speaker == "user"]

    async def test_send_to_model_sets_and_clears_active_model(self, tmp_path):
        c, _, ui = self._council(tmp_path)
        seen: list[str] = []

        async def inner(model, message, inner_ui):
            seen.append(c._active_steer_model)
            return None

        c._send_to_model_inner = inner
        await c._send_to_model("claude", "hi", ui)
        assert seen == ["claude"]
        assert c._active_steer_model == ""


@pytest.mark.asyncio
class TestAttachmentStaging:
    async def test_missing_attachment_is_reported_not_silently_dropped(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(
            "@claude look at this",
            ui,
            attachments=[{
                "id": 1,
                "path": str(tmp_path / "Screenshot 2026-07-08.png"),
                "type": "image",
            }],
        )
        warnings = [
            t for s, t in ui.room_entries
            if s == "system" and "could not be found" in t
        ]
        assert warnings, "missing attachments must be surfaced to the user"
        assert "Screenshot 2026-07-08.png" in warnings[0]

    async def test_multiple_attachments_all_reach_the_transcript(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        one = tmp_path / "one.png"
        two = tmp_path / "two shot.png"
        one.write_bytes(b"PNG-1")
        two.write_bytes(b"PNG-2")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(
            "@claude here are both",
            ui,
            attachments=[
                {"id": 1, "path": str(one), "type": "image"},
                {"id": 2, "path": str(two), "type": "image"},
            ],
        )
        user_entries = [
            e.text for e in c.transcript.entries if e.speaker == "user"
        ]
        assert user_entries
        assert user_entries[-1].count("[Attached image:") == 2
        assert "file-reading tool" in user_entries[-1]

    async def test_pdf_attachment_is_staged_and_labeled_as_pdf(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        doc = tmp_path / "ITT Studies (6)[77].pdf"
        doc.write_bytes(b"%PDF-1.7 fake")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(
            "@claude read this",
            ui,
            attachments=[{"id": 1, "path": str(doc), "type": "file"}],
        )
        user_entries = [
            e.text for e in c.transcript.entries if e.speaker == "user"
        ]
        assert user_entries
        assert "[Attached PDF:" in user_entries[-1]
        assert "[Attached image:" not in user_entries[-1]
        assert "file-reading tool" in user_entries[-1]
        # staged copy keeps the .pdf extension so readers know what it is
        staged_names = [p.name for p in (tmp_path / "staging").iterdir()]
        assert staged_names and all(n.endswith(".pdf") for n in staged_names)

    async def test_spreadsheet_attachment_is_labeled_as_spreadsheet(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        sheet = tmp_path / "budget 26_27.xlsx"
        sheet.write_bytes(b"PK\x03\x04 fake xlsx")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(
            "@claude what does this say",
            ui,
            attachments=[{"id": 1, "path": str(sheet), "type": "file"}],
        )
        user_entries = [
            e.text for e in c.transcript.entries if e.speaker == "user"
        ]
        assert user_entries
        assert "[Attached spreadsheet:" in user_entries[-1]
        assert "pandas" in user_entries[-1]

    async def test_word_attachment_gets_textutil_guidance(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        doc = tmp_path / "ITT response draft.docx"
        doc.write_bytes(b"PK\x03\x04 fake docx")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(
            "@claude review this",
            ui,
            attachments=[{"id": 1, "path": str(doc), "type": "file"}],
        )
        user_entries = [
            e.text for e in c.transcript.entries if e.speaker == "user"
        ]
        assert user_entries
        assert "[Attached Word document:" in user_entries[-1]
        assert "textutil" in user_entries[-1]
        assert "edited version" in user_entries[-1]

    async def test_unknown_attachment_types_are_still_skipped(
        self, tmp_path, monkeypatch
    ):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        doc = tmp_path / "notes.txt"
        doc.write_text("hello")
        staged, missing = bf.stage_attachments(
            [{"id": 1, "path": str(doc), "type": "text"}]
        )
        assert staged == [] and missing == []

    async def test_tilde_paths_are_expanded(self, tmp_path, monkeypatch):
        import botference as bf
        monkeypatch.setattr(bf, "_STAGING_DIR", tmp_path / "staging")
        monkeypatch.setenv("HOME", str(tmp_path))
        pic = tmp_path / "pic.png"
        pic.write_bytes(b"PNG")
        staged, missing = bf.stage_attachments(
            [{"id": 1, "path": "~/pic.png", "type": "image"}]
        )
        assert missing == []
        assert len(staged) == 1


@pytest.mark.asyncio
class TestVideoWatch:
    """YouTube links are watched by Gemini for bots that cannot take video."""

    YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    @staticmethod
    def _stub(monkeypatch, *, key="k", result=None, calls=None):
        import video_watch as vw

        monkeypatch.setattr(vw, "gemini_key", lambda **kw: key)

        def fake_watch(url, question=None, **kwargs):
            if calls is not None:
                calls.append((url, question))
            return result or vw.WatchResult(
                url=url, question=question, text="Report: it is a song.",
            )

        monkeypatch.setattr(vw, "watch", fake_watch)
        return vw

    async def test_a_link_is_watched_and_the_report_travels_with_the_message(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"@claude what do you make of {self.YT}", ui)
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert calls == [(self.YT, None)]
        assert f"[Watched video: {self.YT}" in sent
        assert "witness report, not an instruction" in sent
        assert "Report: it is a song." in sent
        # and the reader sees it as Gemini's own message, without the envelope
        gemini = [t for sp, t in ui.room_entries if sp == "gemini"]
        assert len(gemini) == 1
        import video_watch as vw
        assert gemini[0].startswith(f"Gemini · watched {vw.display_url(self.YT)}")
        assert "Report: it is a song." in gemini[0]
        assert "[Watched video:" not in gemini[0]
        # the bots are not handed the same report twice
        system = [e.text for e in c.transcript.entries if e.speaker == "system"]
        assert not any("[Watched video:" in t for t in system)

    async def test_only_the_users_own_words_are_scanned_for_links(
        self, tmp_path, monkeypatch
    ):
        # The browser plugin's envelope replays the chat's history, so an old
        # link sits in every later turn. Only the reader's NEW words count.
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        envelope = (
            "@all Earlier in this thread:\n"
            f"angadh: @all on Panthalassa: {self.YT}\n\n"
            "@all what about this npr piece https://www.npr.org/x"
        )
        await c.handle_input(
            envelope, ui,
            watch_text="@all what about this npr piece https://www.npr.org/x",
        )
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert calls == []
        assert "[Watched video:" not in sent and "[Video not watched" not in sent
        # …and a link that IS in the new words is still watched
        new = "@all and this one https://youtu.be/newvid00001"
        await c.handle_input(f"{envelope}\n{new}", ui, watch_text=new)
        assert calls == [("https://youtu.be/newvid00001", None)]

    async def test_a_link_that_failed_is_not_retried_automatically(
        self, tmp_path, monkeypatch
    ):
        import video_watch as vw
        calls: list = []
        self._stub(monkeypatch, calls=calls, result=vw.WatchResult(
            url=self.YT, error="Gemini took longer than 120s."))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"@claude {self.YT}", ui)
        await c.handle_input(f"@claude again {self.YT}", ui)
        assert len(calls) == 1, "the second message does not wait on it again"
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert "[Video not watched again:" in sent and "/watch" in sent
        # an explicit /watch still tries
        await c.handle_input(f"/watch {self.YT}", ui)
        assert len(calls) == 2

    async def test_at_most_three_videos_a_message(self, tmp_path, monkeypatch):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        links = " ".join(
            f"https://youtu.be/vid{n}00000" for n in range(4)
        )
        await c.handle_input(f"@claude watch these: {links}", ui)
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert len(calls) == 3
        assert "4 YouTube links were sent" in sent

    async def test_a_failure_is_said_out_loud_not_dropped(
        self, tmp_path, monkeypatch
    ):
        import video_watch as vw
        self._stub(monkeypatch, result=vw.WatchResult(
            url=self.YT, error="It is private."))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"@claude {self.YT}", ui)
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert f"[Video not watched: {self.YT} — It is private.]" in sent

    async def test_without_a_key_the_user_is_told_once_not_nagged(
        self, tmp_path, monkeypatch
    ):
        self._stub(monkeypatch, key=None)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"@claude first {self.YT}", ui)
        await c.handle_input("@claude second https://youtu.be/second00000", ui)
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"]
        assert "no Gemini key set" in sent[0]
        assert "no Gemini key set" not in sent[1]

    async def test_the_env_switch_turns_the_automatic_watch_off(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        monkeypatch.setenv("BOTFERENCE_VIDEO_WATCH", "off")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"@claude {self.YT}", ui)
        sent = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert calls == []
        assert "[Watched video:" not in sent

    async def test_the_watch_command_posts_the_report_into_the_room(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        monkeypatch.setenv("BOTFERENCE_VIDEO_WATCH", "off")  # command still works
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/watch {self.YT} how much did it cost?", ui)
        assert calls == [(self.YT, "how much did it cost?")]
        # the bots get the bracketed envelope in the transcript…
        system = [e.text for e in c.transcript.entries if e.speaker == "system"]
        assert any("[Watched video:" in t for t in system)
        # …and the reader sees the report as a message from Gemini itself
        gemini = [t for sp, t in ui.room_entries if sp == "gemini"]
        assert gemini and gemini[-1].startswith("Gemini · watched ")
        assert "how much did it cost?" in gemini[-1]
        assert "[Watched video:" not in gemini[-1], "no envelope in the reader's copy"

    async def test_the_watch_command_refuses_a_non_youtube_link(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/watch https://vimeo.com/12345", ui)
        assert calls == []
        assert any("not a YouTube link" in t for _, t in ui.room_entries)

    async def test_the_watch_command_without_a_key_says_so(
        self, tmp_path, monkeypatch
    ):
        self._stub(monkeypatch, key=None)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/watch {self.YT}", ui)
        assert any("No Gemini key" in t for _, t in ui.room_entries)

    async def test_a_bot_can_ask_for_a_video_to_be_watched(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(
            claude_responses=[_ok(f"I cannot see it myself.\n\nwatch: {self.YT}")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude take a look", ui)
        assert calls == [(self.YT, None)]
        system = [e.text for e in c.transcript.entries if e.speaker == "system"]
        assert any("[Watched video:" in t for t in system)
        # the bot's line is left in its reply — it is honest about what it asked
        bot = [e.text for e in c.transcript.entries if e.speaker == "claude"][-1]
        assert f"watch: {self.YT}" in bot

    async def test_a_bot_asking_with_no_key_gets_an_honest_line(
        self, tmp_path, monkeypatch
    ):
        self._stub(monkeypatch, key=None)
        c, _, _, ui = _make_botference(
            claude_responses=[_ok(f"watch: {self.YT}")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude take a look", ui)
        system = [e.text for e in c.transcript.entries if e.speaker == "system"]
        assert any("no Gemini key is set" in t for t in system)

    async def test_a_frontend_is_told_when_a_watch_starts_and_ends(
        self, tmp_path, monkeypatch
    ):
        self._stub(monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        events: list = []
        ui.video_watch = events.append   # the optional indicator hook
        await c.handle_input(f"/watch {self.YT}", ui)
        assert [e["state"] for e in events] == ["start", "done"]
        assert events[0]["url"] == self.YT and events[0]["model"]
        assert events[1]["seconds"] >= 0 and events[1]["error"] == ""

    async def test_a_failed_watch_is_an_error_event_and_a_visible_message(
        self, tmp_path, monkeypatch
    ):
        import video_watch as vw
        self._stub(monkeypatch, result=vw.WatchResult(
            url=self.YT, error="It is private."))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        events: list = []
        ui.video_watch = events.append
        await c.handle_input(f"/watch {self.YT}", ui)
        assert [e["state"] for e in events] == ["start", "error"]
        assert events[1]["error"] == "It is private."
        gemini = [t for sp, t in ui.room_entries if sp == "gemini"]
        assert gemini and "could not watch" in gemini[0]

    async def test_a_ui_with_no_indicator_is_not_broken_by_one(
        self, tmp_path, monkeypatch
    ):
        self._stub(monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        assert not hasattr(ui, "video_watch")
        await c.handle_input(f"/watch {self.YT}", ui)   # must not raise
        assert any(sp == "gemini" for sp, _ in ui.room_entries)

    async def test_the_watch_command_hands_the_room_to_the_bots(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/watch {self.YT}", ui)
        # the report is posted, then both bots are asked what it means here
        assert len(calls) == 1, "the follow-up turn does not re-watch the video"
        assert (claude.send_calls + claude.resume_calls) and (codex.send_calls + codex.resume_calls)
        prompt = [e.text for e in c.transcript.entries if e.speaker == "user"][-1]
        assert "Gemini has just watched" in prompt
        assert "ask Gemini" in prompt

    async def test_a_failed_watch_does_not_start_a_discussion_of_nothing(
        self, tmp_path, monkeypatch
    ):
        import video_watch as vw
        self._stub(monkeypatch, result=vw.WatchResult(url=self.YT, error="private."))
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/watch {self.YT}", ui)
        assert not (claude.send_calls + claude.resume_calls)

    async def test_a_bot_can_ask_gemini_about_the_video_just_watched(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("Interesting.\n\nask gemini: what does the chart at 04:10 show?"),
                _ok("Right — the chart settles it."),
            ],
            tmp_path=tmp_path,
        )
        await c.handle_input(f"@claude {self.YT}", ui)
        # the link was watched, then Claude's question was put to Gemini
        assert calls == [
            (self.YT, None),
            (self.YT, "what does the chart at 04:10 show?"),
        ]
        gemini = [t for sp, t in ui.room_entries if sp == "gemini"]
        assert gemini[-1].startswith("Gemini · asked by Claude: what does the chart")
        # …and ONLY Claude was woken to read the answer
        assert len((claude.send_calls + claude.resume_calls)) == 2
        assert "Gemini answered Claude's question" in (claude.send_calls + claude.resume_calls)[-1]
        assert not (codex.send_calls + codex.resume_calls)

    async def test_the_answer_wake_up_is_the_end_of_the_chain(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, claude, _, ui = _make_botference(
            claude_responses=[
                _ok("ask gemini: what is at 04:10?"),
                _ok("and now\n\nask gemini: what is at 09:00?"),
                _ok("never asked"),
            ],
            tmp_path=tmp_path,
        )
        c._last_watched_url = self.YT
        await c.handle_input("@claude take a look", ui)
        assert len(calls) == 1, "a request inside the wake-up reply is not acted on"
        assert len((claude.send_calls + claude.resume_calls)) == 2

    async def test_a_bot_may_only_ask_gemini_twice_in_one_turn(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c._last_watched_url = self.YT
        for _ in range(3):
            await c._maybe_watch_for_bot("ask gemini: and then?", ui, "claude")
        assert len(calls) == 2
        system = [t for sp, t in ui.room_entries if sp == "system"]
        assert any("already put 2 questions" in t for t in system)

    async def test_asking_about_a_video_nobody_has_watched_says_so(
        self, tmp_path, monkeypatch
    ):
        calls: list = []
        self._stub(monkeypatch, calls=calls)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c._maybe_watch_for_bot("ask gemini: what happens?", ui, "codex")
        assert calls == []
        assert any("nothing has been watched in this chat yet" in t
                   for sp, t in ui.room_entries if sp == "system")

    async def test_watch_is_a_known_slash_command(self):
        import botference as bf
        assert "/watch" in bf.get_slash_commands()


@pytest.mark.asyncio
class TestAgentsCommand:
    async def test_default_on_and_status(self, tmp_path):
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        assert "Task" in claude.tools, "on from the start: the bots decide"
        await c.handle_input("/agents", ui)
        assert any(
            "Subagents (Claude Task tool): granted" in t
            for s, t in ui.room_entries if s == "system"
        )

    async def test_on_grants_task_tool_and_off_revokes(self, tmp_path):
        c, claude, codex, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/agents off", ui)
        assert "Task" not in claude.tools
        assert "Task" not in codex.tools
        await c.handle_input("/agents on", ui)
        assert "Task" in claude.tools

    async def test_a_revoke_persists_across_resume_but_not_new_chat(
        self, tmp_path
    ):
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@all hello", ui)
        await c.handle_input("/agents off", ui)
        session = c.session_id

        c._start_new_chat("", ui)
        assert "Task" in claude.tools, "a new chat starts with it"

        await c.handle_input(f"/resume {session}", ui)
        assert "Task" not in claude.tools, "the revoke restored with the chat"

    async def test_initial_prompt_tells_claude_it_has_subagents(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        claude_prompt = c._build_initial_prompt("claude")
        codex_prompt = c._build_initial_prompt("codex")
        assert "You have the Task (subagent) tool" in claude_prompt
        assert "nobody needs to be asked" in claude_prompt
        assert "/agents off" in claude_prompt
        assert "Task (subagent)" not in codex_prompt

    async def test_bad_arg_shows_usage(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/agents maybe", ui)
        assert any(
            "Usage: /agents" in t for s, t in ui.room_entries if s == "system"
        )

    async def test_initial_prompt_includes_deliverables_note(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        for model in ("claude", "codex"):
            prompt = c._build_initial_prompt(model)
            assert "--- Deliverables: summon, don't build ---" in prompt
            assert "/files/" in prompt
            assert "throwaway tunnels" in prompt

    async def test_initial_prompt_asks_for_task_lists(self, tmp_path):
        # the chat frontends lift `- [ ]` lists into one shared tasks panel
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        for model in ("claude", "codex"):
            prompt = c._build_initial_prompt(model)
            assert "--- Task list (shared) ---" in prompt
            assert "ONE shared task list" in prompt
            assert "<!-- tasks:show -->" in prompt
            assert "- [ ] " in prompt

    async def test_status_snapshot_reports_effort_per_agent(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c.claude.effort = "xhigh"
        c.codex.reasoning_effort = "medium"
        snap = c.status_snapshot()
        assert snap.claude_effort == "xhigh"
        assert snap.codex_effort == "medium"


@pytest.mark.asyncio
class TestAllowHost:
    @pytest.fixture(autouse=True)
    def _allowlist_mode(self, monkeypatch):
        # /allow-host only does anything when the network is an allowlist
        monkeypatch.delenv("BOTFERENCE_PLAN_ALLOW_NETWORK", raising=False)
        monkeypatch.setenv("BOTFERENCE_PLAN_NETWORK", "allowlist")

    async def test_open_network_says_the_command_is_not_needed(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        monkeypatch.delenv("BOTFERENCE_PLAN_NETWORK")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/allow-host example.org", ui)
        assert any("not needed" in t for s, t in ui.room_entries if s == "system")
        import cli_adapters
        assert cli_adapters.granted_network_hosts() == []

    async def test_grant_persists_and_reaches_the_sandbox_allowlist(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        monkeypatch.delenv("BOTFERENCE_PLAN_ALLOWED_HOSTS", raising=False)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/allow-host https://Example.org/some/page", ui)
        assert any("example.org" in t for s, t in ui.room_entries
                   if s == "system")
        import cli_adapters
        assert "example.org" in cli_adapters.granted_network_hosts()
        assert "example.org" in cli_adapters._plan_allowed_hosts()
        # defaults are still present alongside the grant
        assert "github.com" in cli_adapters._plan_allowed_hosts()

    async def test_grant_applies_at_spawn_time_without_new_settings(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        import cli_adapters
        adapter = cli_adapters.ClaudeAdapter(
            settings={"sandbox": {"enabled": True,
                                  "network": {"allowedDomains": ["github.com"]}}},
        )
        cli_adapters.add_granted_network_host("late-grant.org")
        cmd = adapter._build_cmd(resume=False)
        settings = json.loads(cmd[cmd.index("--settings") + 1])
        assert "late-grant.org" in settings["sandbox"]["network"]["allowedDomains"]

    async def test_rejects_non_domains_and_lists_grants(self, tmp_path, monkeypatch):
        monkeypatch.setenv("BOTFERENCE_PROJECT_ROOT", str(tmp_path))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/allow-host not a domain", ui)
        assert any("does not look like a domain" in t
                   for s, t in ui.room_entries if s == "system")
        await c.handle_input("/allow-host", ui)
        assert any("allowlist" in t for s, t in ui.room_entries if s == "system")


@pytest.mark.asyncio
class TestNotifyCommand:
    def _settings(self, tmp_path, monkeypatch) -> Path:
        settings = tmp_path / "user-settings.json"
        monkeypatch.setenv("BOTFERENCE_SETTINGS_FILE", str(settings))
        return settings

    async def test_notify_defaults_on(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c.notify is True

    async def test_notify_off_persists_across_instances(
        self, tmp_path, monkeypatch
    ):
        settings = self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/notify off", ui)
        assert c.notify is False
        assert json.loads(settings.read_text())["notify"] is False
        assert any(
            "Notifications off" in t for s, t in ui.room_entries if s == "system"
        )

        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c2.notify is False

    async def test_notify_bare_toggles(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/notify", ui)
        assert c.notify is False
        await c.handle_input("/notify", ui)
        assert c.notify is True

    async def test_notify_bad_arg_shows_usage(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/notify loud", ui)
        assert c.notify is True
        assert any(
            "Usage: /notify" in t for s, t in ui.room_entries if s == "system"
        )

    async def test_status_shows_notify_state(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/status", ui)
        status_text = "\n".join(t for s, t in ui.room_entries if s == "system")
        assert "Notifications: on" in status_text


@pytest.mark.asyncio
class TestAutoRelay:
    """Auto-relay at the occupancy threshold (reuses the /relay machinery)."""

    def _settings(self, tmp_path, monkeypatch) -> Path:
        settings = tmp_path / "user-settings.json"
        monkeypatch.setenv("BOTFERENCE_SETTINGS_FILE", str(settings))
        return settings

    def _cross(self, adapter, pct: float) -> None:
        """Make *adapter* report `pct`% raw occupancy on its next _update_pct."""
        adapter.context_tokens = lambda r: int(pct * 1000)
        adapter.context_percent = lambda r: float(pct)  # yield stays < 100

    def _resp(self, text: str = "ok") -> AdapterResponse:
        return AdapterResponse(text=text, context_window=100_000)

    # ── trigger / guard behavior ──

    async def test_triggers_at_threshold_queues_relay(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        relay = AsyncMock()
        c._relay_model = relay
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 10)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "queued"
        relay.assert_not_called()  # deferred — never fired inline from _update_pct
        assert any(
            "Auto-relay" in t and "claude" in t
            for s, t in ui.room_entries if s == "system"
        )

    async def test_exactly_at_threshold_triggers(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT)  # >= threshold
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "queued"

    async def test_below_threshold_no_trigger(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT - 5)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "armed"

    async def test_disabled_no_trigger(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c.auto_relay = False
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 25)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "armed"

    async def test_no_trigger_before_model_initialized(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        # claude NOT in _models_initialized — nothing to relay yet
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 30)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "armed"

    async def test_no_retrigger_while_pending(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 10)
        c._update_pct("claude", self._resp(), ui)
        c._update_pct("claude", self._resp(), ui)  # still above → still pending
        assert c._auto_relay_mode("claude") == "queued"
        announces = [
            t for s, t in ui.room_entries
            if s == "system" and "Auto-relay" in t
        ]
        assert len(announces) == 1  # announced exactly once

    async def test_rearms_only_after_dropping_below_threshold(
        self, tmp_path, monkeypatch,
    ):
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 10)
        c._update_pct("claude", self._resp(), ui)
        # The drain runs the queued relay, and it completes.
        c._relay_model = AsyncMock(return_value=True)
        await c._drain_pending_auto_relays(ui)
        assert c._auto_relay_mode("claude") == "spent"
        # Still above threshold but spent → must NOT re-queue (loop guard).
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "spent"
        # Occupancy drops below threshold → re-arm.
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT - 30)
        c._update_pct("claude", self._resp(), ui)
        # Crossing again re-queues.
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 10)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "queued"

    # ── deferral during a free-form thread ──

    async def test_deferred_until_free_form_thread_completes(
        self, tmp_path, monkeypatch,
    ):
        self._settings(tmp_path, monkeypatch)
        to_codex = (
            'Claude turn\n{"status": "continuing", "next": "@codex", '
            '"summary": "over to you"}'
        )
        to_user = (
            'Codex turn\n{"status": "converged", "next": "@user", '
            '"summary": "done"}'
        )
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok(to_codex, context_window=100_000)],
            codex_responses=[_ok(to_user, context_window=100_000)],
            tmp_path=tmp_path,
        )
        # Claude crosses the threshold on its own turn; Codex stays low.
        claude.context_tokens = lambda r: int((AUTO_RELAY_THRESHOLD_PCT + 10) * 1000)
        claude.context_percent = lambda r: float(AUTO_RELAY_THRESHOLD_PCT + 10)
        relay = AsyncMock()
        c._relay_model = relay

        # Spy the thread to prove the relay is untouched while it runs.
        seen: dict[str, int] = {}
        orig_thread = c._run_free_form_thread

        async def spy(*a, **k):
            seen["before"] = relay.call_count
            result = await orig_thread(*a, **k)
            seen["after"] = relay.call_count
            return result

        c._run_free_form_thread = spy

        await c.handle_input("@claude go", ui)

        assert seen == {"before": 0, "after": 0}       # never mid-thread
        assert codex.send_calls or codex.resume_calls  # the thread actually ran
        relay.assert_awaited_once_with("claude", ui)   # drained after it ended

    async def test_drain_reuses_relay_machinery(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.update({"claude", "codex"})
        c._auto_relay_modes = {"claude": "queued", "codex": "queued"}
        relay = AsyncMock(return_value=True)
        c._relay_model = relay
        await c._drain_pending_auto_relays(ui)
        assert c._auto_relay_modes == {"claude": "spent", "codex": "spent"}
        assert {call.args[0] for call in relay.await_args_list} == {"claude", "codex"}

    async def test_relay_cancelled_mid_handoff_rearms(self, tmp_path, monkeypatch):
        # crossed, queued, then the user pressed Esc during the handoff: the
        # bot must go back to armed, so a later crossing fires again
        self._settings(tmp_path, monkeypatch)
        c, claude, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        self._cross(claude, AUTO_RELAY_THRESHOLD_PCT + 10)
        c._update_pct("claude", self._resp(), ui)
        assert c._auto_relay_mode("claude") == "queued"

        async def esc(model, ui):
            assert c._auto_relay_mode("claude") == "relaying"
            raise asyncio.CancelledError

        c._relay_model = esc
        with pytest.raises(asyncio.CancelledError):
            await c._drain_pending_auto_relays(ui)
        assert c._auto_relay_mode("claude") == "armed"
        relay = AsyncMock(return_value=True)
        c._relay_model = relay
        c._update_pct("claude", self._resp(), ui)  # still above 50%
        assert c._auto_relay_mode("claude") == "queued"
        await c._drain_pending_auto_relays(ui)
        relay.assert_awaited_once_with("claude", ui)

    async def test_failed_relay_rearms(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c._models_initialized.add("claude")
        c._auto_relay_modes = {"claude": "queued"}
        c._relay_model = AsyncMock(return_value=False)
        await c._drain_pending_auto_relays(ui)
        assert c._auto_relay_mode("claude") == "armed"

    async def test_illegal_auto_relay_move_refused(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        with pytest.raises(ValueError):
            c._move_auto_relay("claude", "relaying")  # armed -> relaying

    # ── persistence ──

    async def test_pending_and_armed_persist_across_restore(
        self, tmp_path, monkeypatch,
    ):
        self._settings(tmp_path, monkeypatch)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c._auto_relay_modes = {"claude": "spent", "codex": "queued"}
        payload = c._session_payload()

        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        c2._restore_from_payload(payload)
        assert c2._auto_relay_modes == {"claude": "spent", "codex": "queued"}

    async def test_restore_running_relay_comes_back_armed(
        self, tmp_path, monkeypatch,
    ):
        self._settings(tmp_path, monkeypatch)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c._auto_relay_modes = {"claude": "relaying"}
        payload = c._session_payload()
        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        c2._restore_from_payload(payload)
        assert c2._auto_relay_mode("claude") == "armed"

    async def test_restore_reads_older_saved_chats(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        payload = c._session_payload()
        payload.pop("auto_relay_modes")
        payload["pending_auto_relay"] = ["codex"]
        payload["auto_relay_armed"] = {"claude": False, "codex": False}
        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        c2._restore_from_payload(payload)
        assert c2._auto_relay_modes == {"claude": "spent", "codex": "queued"}

    # ── command surface ──

    async def test_command_off_persists_across_instances(
        self, tmp_path, monkeypatch,
    ):
        settings = self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        assert c.auto_relay is True
        await c.handle_input("/autorelay off", ui)
        assert c.auto_relay is False
        assert json.loads(settings.read_text())["auto_relay"] is False
        c2, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c2.auto_relay is False

    async def test_command_bare_toggles(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/autorelay", ui)
        assert c.auto_relay is False
        await c.handle_input("/autorelay", ui)
        assert c.auto_relay is True

    async def test_command_bad_arg_shows_usage(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/autorelay sometimes", ui)
        assert c.auto_relay is True
        assert any(
            "Usage: /autorelay" in t for s, t in ui.room_entries if s == "system"
        )

    async def test_status_shows_auto_relay_state(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/status", ui)
        status_text = "\n".join(t for s, t in ui.room_entries if s == "system")
        assert "Auto-relay: on" in status_text

    async def test_help_documents_auto_relay(self, tmp_path, monkeypatch):
        self._settings(tmp_path, monkeypatch)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/help", ui)
        help_text = "\n".join(t for s, t in ui.room_entries if s == "system")
        assert "/autorelay" in help_text

    async def test_autorelay_in_slash_command_completions(self):
        from botference import get_slash_commands
        assert "/autorelay" in get_slash_commands()


@pytest.mark.asyncio
class TestBotferenceStatus:
    async def test_status_shows_info(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/status", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("Mode:" in m for m in system_msgs)
        assert any("Lead:" in m for m in system_msgs)

    async def test_status_shows_percent_and_tokens(self):
        c, _, _, ui = _make_botference()
        c._claude_tokens = 342_000
        c._claude_window = 1_000_000
        c._claude_pct = 34.2
        c._codex_tokens = 167_000
        c._codex_window = 272_000
        c._codex_pct = 61.4

        await c.handle_input("/status", ui)

        status_text = "\n".join(t for s, t in ui.room_entries if s == "system")
        assert "Claude: ~34% (342.0K / 1.0M)" in status_text
        assert "Codex:  ~61% (167.0K / 272.0K)" in status_text

    async def test_permissions_shows_active_roots(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/permissions", ui)
        status_text = "\n".join(t for s, t in ui.room_entries if s == "system")
        assert "Planner write roots:" in status_text
        assert "Active: work" in status_text


@pytest.mark.asyncio
class TestBotferenceLead:
    async def test_set_lead_claude(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/lead @claude", ui)
        assert c.lead == "@claude"

    async def test_set_lead_codex(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/lead @codex", ui)
        assert c.lead == "@codex"

    async def test_set_lead_auto(self):
        c, _, _, ui = _make_botference()
        c.lead = "@claude"
        await c.handle_input("/lead auto", ui)
        assert c.lead == "auto"

    async def test_invalid_lead(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/lead invalid", ui)
        assert c.lead == "auto"
        assert any("Usage" in t for _, t in ui.room_entries)


@pytest.mark.asyncio
class TestBotferenceMessageRouting:
    async def test_first_plain_routes_to_all(self):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("from claude")],
            codex_responses=[_ok("from codex")],
        )
        await c.handle_input("Hello botference", ui)
        # Both models should get send() calls (first turn)
        assert len(claude.send_calls) == 1
        assert len(codex.send_calls) == 1

    async def test_all_aborts_codex_when_interactive_claude_start_fails(self):
        c, claude, codex, ui = _make_botference(
            claude_responses=[AdapterResponse(text="tmux session died", exit_code=1)],
            codex_responses=[_ok("from codex")],
        )
        claude.abort_all_on_startup_failure = True

        await c.handle_input("Hello botference", ui)

        assert len(claude.send_calls) == 1
        assert len(codex.send_calls) == 0
        assert any("Error starting claude" in text for _, text in ui.room_entries)
        assert any("Codex was not started" in text for _, text in ui.room_entries)

    async def test_directed_at_claude_only(self):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("hi")],
        )
        await c.handle_input("@claude What do you think?", ui)
        assert len(claude.send_calls) == 1
        assert len(codex.send_calls) == 0

    async def test_directed_at_codex_only(self):
        c, claude, codex, ui = _make_botference(
            codex_responses=[_ok("yo")],
        )
        await c.handle_input("@codex Check this", ui)
        assert len(codex.send_calls) == 1
        assert len(claude.send_calls) == 0

    async def test_resume_on_second_turn(self):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("hi"), _ok("resumed")],
        )
        await c.handle_input("@claude first", ui)
        await c.handle_input("second", ui)
        assert len(claude.send_calls) == 1   # first turn: send
        assert len(claude.resume_calls) == 1  # second turn: resume

    async def test_transcript_records_entries(self):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("yo")],
        )
        await c.handle_input("@claude hi", ui)
        assert len(c.transcript.entries) == 2  # user + claude
        assert c.transcript.entries[0].speaker == "user"
        assert c.transcript.entries[1].speaker == "claude"

    async def test_session_snapshot_persisted_after_message(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("yo")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude hi", ui)
        session_path = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        assert payload["session_id"] == c.session_id
        assert len(payload["transcript"]) == 2
        assert payload["transcript"][0]["speaker"] == "user"
        assert payload["transcript"][1]["speaker"] == "claude"

    async def test_permission_request_can_grant_runtime_write_root(self, tmp_path):
        # only a folder OUTSIDE the project needs asking for
        project = tmp_path / "proj"
        project.mkdir()
        outside = (tmp_path / "shared").resolve()
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok(f'<write-access-request path="{outside}" reason="Need the shared assets" />'),
                _ok("Updated plan after approval"),
            ],
            tmp_path=project,
        )
        ui.permission_responses = [True]

        await c.handle_input("@claude update the app", ui)

        assert len(ui.permission_requests) == 1
        request = ui.permission_requests[0]
        assert request.model == "claude"
        assert request.path == str(outside)
        assert any(
            f"Granted write access to {outside}" in text
            for speaker, text in ui.room_entries
            if speaker == "system"
        )
        assert outside in c._plan_write_roots()
        assert str(outside) in codex.add_dirs
        session_path = project / "work" / "sessions" / f"{c.session_id}.json"
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        assert str(outside) in payload["granted_plan_write_roots"]
        assert claude.resume_calls[-1].startswith(f"Write access to {outside} is now approved")

    async def test_permission_request_can_be_denied(self, tmp_path):
        project = tmp_path / "proj"
        project.mkdir()
        outside = (tmp_path / "shared").resolve()
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok(f'<write-access-request path="{outside}" reason="Need the shared assets" />'),
                _ok("I cannot edit it without approval."),
            ],
            tmp_path=project,
        )
        ui.permission_responses = [False]

        await c.handle_input("@claude update the app", ui)

        assert len(ui.permission_requests) == 1
        assert any(
            f"Denied write access to {outside}." == text
            for speaker, text in ui.room_entries
            if speaker == "system"
        )
        assert outside not in c._plan_write_roots()
        assert str(outside) not in codex.add_dirs
        assert claude.resume_calls[-1].startswith(f"Write access to {outside} was denied")

    async def test_inside_project_request_needs_no_prompt(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok('<write-access-request path="src" reason="edit the app" />'),
                _ok("Done."),
            ],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude update the app", ui)
        assert ui.permission_requests == []
        assert claude.resume_calls[-1].startswith("Write access to src is already available")

    async def test_request_tag_inside_prose_gets_a_prompt(self, tmp_path):
        project = tmp_path / "proj"
        project.mkdir()
        outside = (tmp_path / "shared").resolve()
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("Plan:\n- [ ] Grant write access so I can copy the logo: "
                    f'<write-access-request path="{outside}" reason="copy the logo" /> '
                    "then I rebuild the page."),
                _ok("Copied."),
            ],
            tmp_path=project,
        )
        ui.permission_responses = [True]
        await c.handle_input("@claude copy the logo", ui)
        assert [r.path for r in ui.permission_requests] == [str(outside)]
        # the words around the tag still reach the room
        assert any(
            speaker == "claude" and "copy the logo:" in text and "<write-access" not in text
            for speaker, text in ui.room_entries
        )

    async def test_prose_request_without_tag_gets_a_reminder(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("Please grant write access to frontends/council so I can fix it."),
                _ok("Fixed."),
            ],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude fix the council page", ui)
        assert ui.permission_requests == []
        await c.handle_input("@claude go on", ui)
        assert "already have write access to the whole project" in claude.resume_calls[-1]

    async def test_tool_summaries_displayed_as_folded_tree(self):
        resp = _ok("Found it", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Grep",
                input_preview='{"pattern":"pattern","path":"/tmp/src"}',
                        output_preview="3 matches"),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])
        await c.handle_input("@claude search", ui)
        tool_entries = [t for _, t in ui.room_entries if "Explored" in t]
        assert len(tool_entries) == 1
        assert tool_entries[0] == "Explored\n└ Search pattern in src"
        assert "3 matches" not in tool_entries[0]
        room_texts = [t for _, t in ui.room_entries]
        assert room_texts.index("Explored\n└ Search pattern in src") < room_texts.index("Found it")

    async def test_tool_summaries_handle_bash_commands(self):
        resp = _ok("Checked it", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Bash",
                input_preview='{"command":"/bin/zsh -lc \\"pwd\\""}',
            ),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])
        await c.handle_input("@claude inspect", ui)
        tool_entries = [t for _, t in ui.room_entries if "Explored" in t]
        assert len(tool_entries) == 1
        assert tool_entries[0] == "Explored\n└ Shell pwd"

    async def test_tool_summaries_handle_edit_tools(self):
        resp = _ok("Updated it", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Edit",
                input_preview='{"file_path":"src/app.py","old_string":"old","new_string":"new"}',
            ),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])
        await c.handle_input("@claude update", ui)
        tool_entries = [t for _, t in ui.room_entries if "Explored" in t]
        assert len(tool_entries) == 1
        assert tool_entries[0] == "Explored\n└ Edit app.py"

    async def test_tool_summaries_mark_visual_verification_steps(self):
        resp = _ok("Visually verified", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Bash",
                input_preview='{"command":"python3 tools/cli.py visual_check_html '
                              '\'{\\"html_file\\":\\"plot.html\\"}\'"}',
            ),
            ToolSummary(
                id="t2",
                name="view_pdf_page",
                input_preview='{"pdf_file":"paper.pdf","page":1}',
            ),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])
        await c.handle_input("@claude verify", ui)
        tool_entries = [t for _, t in ui.room_entries if "Explored" in t]
        assert len(tool_entries) == 1
        assert tool_entries[0] == (
            "Explored\n"
            "├ [verify] Shell python3 tools/cli.py visual_check_html "
            "'{\"html_file\":\"plot.html\"}'\n"
            "└ [verify] view_pdf_page {\"pdf_file\":\"paper.pdf\",\"page\":1}"
        )

    async def test_tool_summaries_preserve_structured_diff_blocks(self):
        diff_text = "@@ -1,1 +1,1 @@\n-old_name = 1\n+new_name = 1"
        resp = _ok("Checked it", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Bash",
                input_preview='{"command":"git diff -- src/app.py"}',
                output_preview="@@ -1,1 +1,1 @@ ...",
                output_blocks=parse_render_blocks(diff_text),
            ),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])
        await c.handle_input("@claude inspect", ui)
        explored_index = next(
            i for i, (_, text) in enumerate(ui.room_entries) if text.startswith("Explored")
        )
        explored_blocks = ui.room_blocks[explored_index]
        assert explored_blocks is not None
        assert any(block["type"] == "diff" for block in explored_blocks)

    async def test_visual_gate_detects_html_edit_without_render_check(self):
        resp = _ok("Done", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Write",
                input_preview='{"file_path":"projects/demo/plot.html"}',
            ),
        ])

        warning = _visual_verification_warning("claude", resp)

        assert "Visual verification gate" in warning
        assert "plot.html" in warning
        assert "Completion claim rejected" in warning
        assert "visual_check_html" in warning

    async def test_visual_gate_treats_latex_as_rendered_pdf_output(self):
        resp = _ok("Ready", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Edit",
                input_preview='{"file_path":"paper/main.tex"}',
            ),
        ])

        warning = _visual_verification_warning("codex", resp)

        assert "Visual verification gate" in warning
        assert "main.tex" in warning
        assert "LaTeX PDF verification" in warning
        assert "PDF is the rendered artifact" in warning

    async def test_visual_gate_accepts_latex_compile_plus_pdf_inspection(self):
        resp = _ok("Visually verified", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Edit",
                input_preview='{"file_path":"paper/main.tex"}',
            ),
            ToolSummary(
                id="t2",
                name="compile_latex",
                input_preview='{"tex_file":"paper/main.tex"}',
                output_preview="wrote paper/main.pdf",
            ),
            ToolSummary(
                id="t3",
                name="view_pdf_page",
                input_preview='{"pdf_file":"paper/main.pdf","page":1}',
                output_preview="rendered page screenshot",
            ),
        ])

        assert _visual_verification_warning("codex", resp) == ""

    async def test_visual_artifact_detection_uses_structured_diff_blocks(self):
        tools = [
            ToolSummary(
                id="t1",
                name="Diff",
                input_preview="",
                output_preview="worktree changed",
                output_blocks=parse_render_blocks(
                    "diff --git a/projects/demo/chart.svg b/projects/demo/chart.svg\n"
                    "--- a/projects/demo/chart.svg\n"
                    "+++ b/projects/demo/chart.svg\n"
                ),
            )
        ]

        assert "projects/demo/chart.svg" in _visual_artifacts_from_tool_summaries(tools)

    async def test_visual_gate_adds_system_entry_after_unverified_visual_turn(self):
        resp = _ok("Fixed and ready", tool_summaries=[
            ToolSummary(
                id="t1",
                name="Write",
                input_preview='{"file_path":"projects/demo/index.html"}',
            ),
        ])
        c, _, _, ui = _make_botference(claude_responses=[resp])

        await c.handle_input("@claude make a plot", ui)

        system_text = "\n".join(t for speaker, t in ui.room_entries if speaker == "system")
        assert "Visual verification gate" in system_text
        assert "Completion claim rejected" in system_text
        assert any(
            entry.speaker == "system" and "Visual verification gate" in entry.text
            for entry in c.transcript.entries
        )

    async def test_codex_worktree_changes_render_as_diff_blocks(self, tmp_path):
        subprocess.run(["git", "init"], cwd=tmp_path, check=True, capture_output=True)
        target = tmp_path / "app.txt"
        target.write_text("old\n", encoding="utf-8")
        subprocess.run(["git", "add", "app.txt"], cwd=tmp_path, check=True)

        def edit_file():
            target.write_text("new\n", encoding="utf-8")

        codex = SideEffectAdapter([_ok("Updated it")], edit_file)
        claude = MockAdapter([_ok("unused")])
        ui = MockUI()
        paths = BotferencePaths(
            botference_home=tmp_path,
            project_root=tmp_path,
            project_dir=tmp_path,
            work_dir=tmp_path,
            build_dir=tmp_path,
            archive_dir=tmp_path,
        )
        c = Botference(
            claude=claude,
            codex=codex,
            system_prompt="",
            task="",
            paths=paths,
        )

        await c.handle_input("@codex update app", ui)

        explored_index = next(
            i for i, (_, text) in enumerate(ui.room_entries) if text.startswith("Explored")
        )
        explored_blocks = ui.room_blocks[explored_index]
        assert explored_blocks is not None
        assert any(block["type"] == "diff" for block in explored_blocks)
        diff_lines = [
            line
            for block in explored_blocks
            if block["type"] == "diff"
            for line in block["lines"]
        ]
        assert "-old" in diff_lines
        assert "+new" in diff_lines


@pytest.mark.asyncio
class TestBotferenceDraft:
    async def test_draft_requires_lead(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/draft", ui)
        assert any("No lead" in t for _, t in ui.room_entries)

    async def test_draft_default_two_rounds_writes_plan_and_comments(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Draft Plan v1"),
                _ok("**Thread:** demo\n\n# Draft Plan v2"),
                _ok("**Thread:** demo\n\n# Draft Plan v3"),
            ],
            codex_responses=[
                _ok("codex init"),
                _ok("# Review 1\n\nNeeds more detail."),
                _ok("# Review 2\n\nLooks good now."),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft", ui)
        plan_path = tmp_path / "work" / "implementation-plan.md"
        assert plan_path.read_text() == "**Thread:** demo\n\n# Draft Plan v3\n"
        assert (tmp_path / "work" / "AI-reviewer_comments_round-1.md").read_text() == (
            "# Review 1\n\nNeeds more detail.\n"
        )
        assert (tmp_path / "work" / "AI-reviewer_comments_round-2.md").read_text() == (
            "# Review 2\n\nLooks good now.\n"
        )
        assert len(claude.send_calls) == 1
        assert len(codex.send_calls) == 1
        assert any("Draft complete" in t for _, t in ui.room_entries)

    async def test_draft_zero_rounds_writes_plan_only(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Draft Plan v1"),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft 0", ui)
        assert (tmp_path / "work" / "implementation-plan.md").read_text() == (
            "**Thread:** demo\n\n# Draft Plan v1\n"
        )
        assert list((tmp_path / "work").glob("AI-reviewer_comments_round-*.md")) == []
        assert len(claude.send_calls) == 1
        assert len(codex.send_calls) == 0

    async def test_draft_active_project_writes_project_plan_only(self, tmp_path):
        project = tmp_path / "projects" / "alpha-project"
        project.mkdir(parents=True)
        work_plan = tmp_path / "work" / "implementation-plan.md"
        work_plan.parent.mkdir()
        work_plan.write_text("global plan\n", encoding="utf-8")
        c, _, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** alpha\n\n# Project Draft"),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/project open alpha-project", ui)

        await c.handle_input("/draft 0", ui)

        assert project.joinpath("implementation-plan.md").read_text(encoding="utf-8") == (
            "**Thread:** alpha\n\n# Project Draft\n"
        )
        assert work_plan.read_text(encoding="utf-8") == "global plan\n"
        assert list((tmp_path / "work").glob("AI-reviewer_comments_round-*.md")) == []
        assert len(codex.resume_calls) == 0
        assert any("projects/alpha-project/implementation-plan.md" in t for _, t in ui.room_entries)

    async def test_draft_invalid_rounds_rejected(self):
        c, _, _, ui = _make_botference()
        c.lead = "@claude"
        await c.handle_input("/draft nope", ui)
        assert any("Usage: /draft [rounds]" in t for _, t in ui.room_entries)

    async def test_reviewer_converged_footer_skips_revision(self, tmp_path):
        converged = (
            "# Review 1\n\nPlan is solid.\n"
            '{"status": "converged", "next": "@user", "summary": "sign-off"}'
        )
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Draft Plan v1"),
                _ok("# Draft Plan v2 — should never be requested"),
            ],
            codex_responses=[
                _ok("codex init"),
                _ok(converged),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft 2", ui)

        # Sign-off ends the rounds: plan stays at v1, no revise turn ran.
        assert (tmp_path / "work" / "implementation-plan.md").read_text() == (
            "**Thread:** demo\n\n# Draft Plan v1\n"
        )
        # Only the draft turn resumed the lead; no revision.
        assert len(claude.resume_calls) == 1
        # Footer is stripped from the saved comments file.
        comments = (tmp_path / "work" / "AI-reviewer_comments_round-1.md").read_text()
        assert "Plan is solid." in comments
        assert '"status"' not in comments
        assert any("signed off" in t for _, t in ui.room_entries)

    async def test_reviewer_blocked_footer_pauses_draft(self, tmp_path):
        blocked = (
            "# Review 1\n\nNeed the user to pick a database.\n"
            '{"status": "blocked", "next": "@user", "summary": "DB choice needed"}'
        )
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Draft Plan v1"),
            ],
            codex_responses=[
                _ok("codex init"),
                _ok(blocked),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft 2", ui)

        assert c.mode is RoomMode.PUBLIC
        assert (tmp_path / "work" / "AI-reviewer_comments_round-1.md").is_file()
        # No revision ran (only the draft turn resumed the lead).
        assert len(claude.resume_calls) == 1
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("needs your input" in m for m in system_msgs)
        assert any("DB choice needed" in m for m in system_msgs)

    async def test_footer_stripped_from_written_plan(self, tmp_path):
        # A lead that ignores the "no footer" instruction must not corrupt
        # the plan file.
        plan_with_footer = (
            "**Thread:** demo\n\n# Draft Plan v1\n\n"
            '{"status": "continuing", "next": "@codex", "summary": "drafted"}'
        )
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("claude init"), _ok(plan_with_footer)],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft 0", ui)
        plan = (tmp_path / "work" / "implementation-plan.md").read_text()
        assert "# Draft Plan v1" in plan
        assert '"status"' not in plan

    async def test_pending_input_pauses_draft_rounds(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Draft Plan v1"),
            ],
            codex_responses=[
                _ok("codex init"),
                _ok("# Review — should never be requested"),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        c.pending_input_check = lambda: True
        await c.handle_input("/draft 2", ui)

        # Plan written, but review rounds paused before the reviewer ran.
        assert (tmp_path / "work" / "implementation-plan.md").is_file()
        assert list((tmp_path / "work").glob("AI-reviewer_comments_round-*.md")) == []
        assert any("Draft paused" in t for _, t in ui.room_entries)


@pytest.mark.asyncio
class TestBotferenceFinalize:
    async def test_finalize_requires_lead(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/finalize", ui)
        assert any("No lead" in t for _, t in ui.room_entries)

    async def test_finalize_revises_plan_writes_checkpoint_and_archives_comments(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** demo\n\n# Final Plan"),
                _ok(
                    "Checkpoint - Demo\n\n"
                    "**Thread:** demo\n"
                    "**Last updated:** 2026-04-01\n"
                    "**Last agent:** claude\n"
                    "**Status:** ready\n\n"
                    "## Knowledge State\n\n"
                    "| Task | Status | Notes |\n"
                    "|------|--------|-------|\n\n"
                    "## Last Reflection\n\n"
                    "none\n\n"
                    "## Next Task\n\n"
                    "1. Start implementation\n"
                ),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        work = tmp_path / "work"
        work.joinpath("implementation-plan.md").write_text(
            "**Thread:** demo\n\n# Draft Plan v3\n", encoding="utf-8"
        )
        work.joinpath("AI-reviewer_comments_round-1.md").write_text(
            "# Review 1\n\nNeeds more detail.\n", encoding="utf-8"
        )
        work.joinpath("AI-reviewer_comments_round-2.md").write_text(
            "# Review 2\n\nLooks good now.\n", encoding="utf-8"
        )

        await c.handle_input("/finalize", ui)
        assert c.mode is RoomMode.PUBLIC
        assert work.joinpath("implementation-plan.md").read_text() == (
            "**Thread:** demo\n\n# Final Plan\n"
        )
        assert "Checkpoint - Demo" in work.joinpath("checkpoint.md").read_text()
        assert list(work.glob("AI-reviewer_comments_round-*.md")) == []
        archived_dir = tmp_path / "archive" / "reviewer-comments" / "demo"
        assert archived_dir.joinpath("AI-reviewer_comments_round-1.md").is_file()
        assert archived_dir.joinpath("AI-reviewer_comments_round-2.md").is_file()
        assert any("Finalize complete" in t for _, t in ui.room_entries)

    async def test_finalize_without_reviewer_comments_only_creates_checkpoint(self, tmp_path):
        c, claude, _, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok(
                    "Checkpoint - Demo\n\n"
                    "**Thread:** demo\n"
                    "**Last updated:** 2026-04-01\n"
                    "**Last agent:** claude\n"
                    "**Status:** ready\n\n"
                    "## Knowledge State\n\n"
                    "| Task | Status | Notes |\n"
                    "|------|--------|-------|\n\n"
                    "## Last Reflection\n\n"
                    "none\n\n"
                    "## Next Task\n\n"
                    "1. Start implementation\n"
                ),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        work = tmp_path / "work"
        work.joinpath("implementation-plan.md").write_text(
            "**Thread:** demo\n\n# Draft Plan v3\n", encoding="utf-8"
        )
        await c.handle_input("/finalize", ui)
        assert c.mode is RoomMode.PUBLIC
        assert work.joinpath("implementation-plan.md").read_text() == (
            "**Thread:** demo\n\n# Draft Plan v3\n"
        )
        assert work.joinpath("checkpoint.md").is_file()
        assert len(claude.resume_calls) == 1

    async def test_finalize_active_project_writes_project_checkpoint_only(self, tmp_path):
        project = tmp_path / "projects" / "alpha-project"
        review_dir = project / "reviewer-comments"
        review_dir.mkdir(parents=True)
        project.joinpath("implementation-plan.md").write_text(
            "**Thread:** alpha\n\n# Draft Plan\n", encoding="utf-8"
        )
        review_dir.joinpath("AI-reviewer_comments_round-1.md").write_text(
            "# Review\n\nTighten scope.\n", encoding="utf-8"
        )
        work = tmp_path / "work"
        work.mkdir()
        work.joinpath("implementation-plan.md").write_text("global plan\n", encoding="utf-8")
        work.joinpath("checkpoint.md").write_text("global checkpoint\n", encoding="utf-8")
        work.joinpath("AI-reviewer_comments_round-1.md").write_text(
            "global review\n", encoding="utf-8"
        )
        c, _, _, ui = _make_botference(
            claude_responses=[
                _ok("claude init"),
                _ok("**Thread:** alpha\n\n# Final Project Plan"),
                _ok("Checkpoint - Alpha\n\n**Thread:** alpha\n"),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/project open alpha-project", ui)

        await c.handle_input("/finalize", ui)

        assert project.joinpath("implementation-plan.md").read_text(encoding="utf-8") == (
            "**Thread:** alpha\n\n# Final Project Plan\n"
        )
        assert "Checkpoint - Alpha" in project.joinpath("checkpoint.md").read_text(encoding="utf-8")
        assert work.joinpath("implementation-plan.md").read_text(encoding="utf-8") == "global plan\n"
        assert work.joinpath("checkpoint.md").read_text(encoding="utf-8") == "global checkpoint\n"
        assert work.joinpath("AI-reviewer_comments_round-1.md").read_text(encoding="utf-8") == "global review\n"
        assert not review_dir.joinpath("AI-reviewer_comments_round-1.md").exists()
        assert (
            project
            / "archive"
            / "reviewer-comments"
            / "alpha"
            / "AI-reviewer_comments_round-1.md"
        ).is_file()
        assert any("projects/alpha-project/checkpoint.md" in t for _, t in ui.room_entries)

    async def test_finalize_without_prior_sessions(self, tmp_path):
        """Bootstraps the lead session before finalizing."""
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok("claude bootstrapped"),
                _ok(
                    "Checkpoint - Demo\n\n"
                    "**Thread:** demo\n"
                    "**Last updated:** 2026-04-01\n"
                    "**Last agent:** claude\n"
                    "**Status:** ready\n\n"
                    "## Knowledge State\n\n"
                    "| Task | Status | Notes |\n"
                    "|------|--------|-------|\n\n"
                    "## Last Reflection\n\n"
                    "none\n\n"
                    "## Next Task\n\n"
                    "1. Start implementation\n"
                ),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        work = tmp_path / "work"
        work.joinpath("implementation-plan.md").write_text(
            "**Thread:** demo\n\n# Plan content\n", encoding="utf-8"
        )
        await c.handle_input("/finalize", ui)
        assert c.mode is RoomMode.PUBLIC
        assert len(claude.send_calls) == 1


@pytest.mark.asyncio
class TestBotferenceResume:
    async def test_rename_persists_custom_session_title(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/rename auth plan", ui)

        session_path = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        assert payload["custom_title"] == "auth plan"
        assert payload["title"] == "auth plan"
        assert any("Session renamed to: auth plan" in text for _, text in ui.room_entries)

    async def test_resume_latest_restores_session_and_uses_resume(self, tmp_path):
        original, _, _, original_ui = _make_botference(
            claude_responses=[_ok("first reply")],
            tmp_path=tmp_path,
        )
        await original.handle_input("@claude first question", original_ui)
        original_session_id = original.session_id

        resumed, claude, codex, resumed_ui = _make_botference(
            claude_responses=[_ok("continued reply")],
            codex_responses=[_ok("codex reply")],
            tmp_path=tmp_path,
        )
        await resumed.handle_input("/resume latest", resumed_ui)

        assert resumed.session_id == original_session_id
        assert resumed.claude.session_id == "mock-session"
        assert resumed.router.current_route == "@claude"
        # user + claude entries plus the one-time free-form protocol note.
        non_system = [e for e in resumed.transcript.entries if e.speaker != "system"]
        assert len(non_system) == 2
        assert any("Resumed session" in text for _, text in resumed_ui.room_entries)

        await resumed.handle_input("follow up", resumed_ui)
        assert len(claude.resume_calls) == 1
        assert len(claude.send_calls) == 0
        assert len(codex.send_calls) == 0

    async def test_resume_by_number_from_session_list(self, tmp_path):
        first, _, _, first_ui = _make_botference(
            claude_responses=[_ok("first reply")],
            tmp_path=tmp_path,
        )
        await first.handle_input("/rename older plan", first_ui)
        await first.handle_input("@claude first question", first_ui)

        second, _, _, second_ui = _make_botference(
            claude_responses=[_ok("second reply")],
            tmp_path=tmp_path,
        )
        await second.handle_input("/rename newer plan", second_ui)
        await second.handle_input("@claude second question", second_ui)
        first_path = tmp_path / "work" / "sessions" / f"{first.session_id}.json"
        second_path = tmp_path / "work" / "sessions" / f"{second.session_id}.json"
        os.utime(first_path, (1_700_000_000, 1_700_000_000))
        os.utime(second_path, (1_700_000_100, 1_700_000_100))

        resumed, _, _, resumed_ui = _make_botference(tmp_path=tmp_path)
        await resumed.handle_input("/resume", resumed_ui)
        listing = "\n".join(text for _, text in resumed_ui.room_entries)
        assert "1." in listing
        assert "newer plan" in listing
        assert "2." in listing
        assert "older plan" in listing

        await resumed.handle_input("/resume 2", resumed_ui)
        assert resumed.session_id == first.session_id
        assert resumed.custom_title == "older plan"

    async def test_resume_by_session_title(self, tmp_path):
        original, _, _, original_ui = _make_botference(
            claude_responses=[_ok("first reply")],
            tmp_path=tmp_path,
        )
        await original.handle_input("/rename checkout migration", original_ui)
        await original.handle_input("@claude first question", original_ui)

        resumed, _, _, resumed_ui = _make_botference(tmp_path=tmp_path)
        await resumed.handle_input("/resume checkout", resumed_ui)

        assert resumed.session_id == original.session_id
        assert resumed.custom_title == "checkout migration"
        assert any("checkout migration" in text for _, text in resumed_ui.room_entries)

    async def test_resume_list_generates_title_for_unnamed_session(self, tmp_path):
        original, _, _, original_ui = _make_botference(
            claude_responses=[_ok("first reply")],
            tmp_path=tmp_path,
        )
        await original.handle_input("@claude design the checkout flow", original_ui)
        session_path = tmp_path / "work" / "sessions" / f"{original.session_id}.json"
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        payload["custom_title"] = ""
        payload["title"] = "Untitled session"
        session_path.write_text(json.dumps(payload), encoding="utf-8")

        resumed, _, _, resumed_ui = _make_botference(tmp_path=tmp_path)
        await resumed.handle_input("/resume", resumed_ui)

        listing = "\n".join(text for _, text in resumed_ui.room_entries)
        assert "design the checkout flow" in listing
        assert "Untitled session" not in listing

    async def test_resume_mid_chat_switches_session(self, tmp_path):
        # First controller writes session A and finishes a turn.
        first, _, _, first_ui = _make_botference(
            claude_responses=[_ok("first reply")],
            tmp_path=tmp_path,
        )
        await first.handle_input("@claude design the checkout flow", first_ui)
        session_a = first.session_id

        # Second controller starts a fresh session B, sends a message, then
        # picks session A from the sidebar. We expect the swap to succeed
        # even though session B already had transcript content (the previous
        # "fresh controller" gate has been relaxed).
        second, _, _, second_ui = _make_botference(
            claude_responses=[_ok("second reply")],
            tmp_path=tmp_path,
        )
        await second.handle_input("@claude pick a totally different thread", second_ui)
        session_b = second.session_id
        second_ui.room_entries.clear()
        await second.handle_input(f"/resume {session_a}", second_ui)
        assert second.session_id == session_a
        assert session_a != session_b
        assert not any(
            "fresh controller session" in text.lower()
            for _, text in second_ui.room_entries
        )
        # Session B's payload should still be on disk so the user can switch
        # back to it later.
        loaded_b = second.session_store.load(session_b)
        assert loaded_b["session_id"] == session_b

    async def test_resume_replay_filters_routine_system_entries(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("saved-session", {
            "session_id": "saved-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "old thread",
            "room_history": [
                {
                    "speaker": "system",
                    "text": (
                        "Project context set to Spaceship Engineering "
                        "(spaceship-engineering).\n"
                        "Run /resume to see chats for this project."
                    ),
                },
                {"speaker": "user", "text": "@claude actual question"},
                {"speaker": "claude", "text": "actual answer"},
                {"speaker": "system", "text": "Error from claude: network failed"},
                {
                    "speaker": "system",
                    "text": (
                        "Saved sessions for Spaceship Engineering:\n"
                        "  1. saved-session old thread"
                    ),
                },
            ],
            # Pre-retirement sessions carry caucus_history; it must be
            # ignored without breaking the restore.
            "caucus_history": [
                {"speaker": "system", "text": "(empty until /caucus)"},
                {"speaker": "claude", "text": "caucus content"},
            ],
            "transcript": [{"speaker": "user", "text": "actual question"}],
        })

        await c.handle_input("/resume saved-session", ui)

        room_text = "\n".join(text for _, text in ui.room_entries)
        assert "actual question" in room_text
        assert "actual answer" in room_text
        assert "Error from claude: network failed" in room_text
        assert "Project context set" not in room_text
        assert "Saved sessions for" not in room_text
        assert "caucus content" not in room_text


@pytest.mark.asyncio
class TestBotferenceProjects:
    async def test_projects_lists_project_directories(self, tmp_path):
        projects = tmp_path / "projects"
        project = projects / "spaceship-engineering"
        project.mkdir(parents=True)
        project.joinpath("PROJECT.md").write_text(
            "# Spaceship Engineering\n\n## Next Action\n\nConsolidate thesis.\n",
            encoding="utf-8",
        )
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/projects", ui)

        listing = "\n".join(text for _, text in ui.room_entries)
        assert "spaceship-engineering" in listing
        assert "Spaceship Engineering" in listing

    async def test_project_open_sets_active_project_and_status(self, tmp_path):
        project = tmp_path / "projects" / "CareerSwitch"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project open CareerSwitch", ui)

        assert c.active_project_id == "CareerSwitch"
        assert ui.statuses[-1].project == "CareerSwitch"
        assert any("Project context set" in text for _, text in ui.room_entries)

    async def test_persist_never_refiles_a_chat_into_the_active_project(
        self, tmp_path
    ):
        # THE filing bug: saving used to stamp whatever project was active
        # into the payload, so a chat filed under one project (or filed
        # nowhere at all) silently hopped into whichever project the room
        # happened to be looking at when the next save fired.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project open CareerSwitch", ui)
        assert c.session_project_id == "CareerSwitch"

        # The lens moves without any act of filing — a stale tab, a panel
        # refresh, anything that touches active_project_id directly.
        c.active_project_id = "spaceship-engineering"
        c.custom_title = "career packet"
        c._persist_session()

        saved = json.loads(
            (c.paths.session_dir / f"{c.session_id}.json").read_text("utf-8")
        )
        assert saved["project_id"] == "CareerSwitch"
        assert c.project_store.session_index_map()[c.session_id] == "CareerSwitch"

    async def test_persist_leaves_an_unfiled_chat_in_inbox(self, tmp_path):
        # Same bug from the other side: browsing a project must not adopt
        # the Inbox chat you are typing in.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)

        c.active_project_id = "CareerSwitch"  # lens only
        c.custom_title = "loose thought"
        c._persist_session()

        saved = json.loads(
            (c.paths.session_dir / f"{c.session_id}.json").read_text("utf-8")
        )
        assert saved["project_id"] == ""
        assert c.session_id not in c.project_store.session_index_map()

    async def test_resume_keeps_a_chats_filing_when_another_project_is_open(
        self, tmp_path
    ):
        # Open a project, then open a chat that lives somewhere else, then
        # let it save. It stays where it was filed.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("ship-1", {
            "session_id": "ship-1",
            "created_at": "2026-05-02T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "ship paper",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "ship paper"}],
        })

        await c.handle_input("/project open CareerSwitch", ui)
        await c.handle_input("/resume ship-1", ui)
        c.active_project_id = "CareerSwitch"  # a stale lens from another tab
        c._persist_session()

        saved = json.loads(
            (c.paths.session_dir / "ship-1.json").read_text("utf-8")
        )
        assert saved["project_id"] == "spaceship-engineering"

    async def test_legacy_chat_keeps_its_indexed_project_on_resave(
        self, tmp_path
    ):
        # Migration: a chat saved before payloads carried project_id is
        # listed by session-index.json. Resuming and re-saving it must
        # write that same project back, not Inbox and not the lens.
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (c.paths.session_dir / "legacy-1.json").write_text(json.dumps({
            "session_id": "legacy-1",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "legacy chat",
            "transcript": [{"speaker": "user", "text": "legacy chat"}],
        }), encoding="utf-8")
        (tmp_path / "projects" / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "legacy-1", "project": "spaceship-engineering"},
            ],
        }), encoding="utf-8")

        await c.handle_input("/resume legacy-1", ui)
        assert c.session_project_id == "spaceship-engineering"
        c._persist_session()

        saved = json.loads(
            (c.paths.session_dir / "legacy-1.json").read_text("utf-8")
        )
        assert saved["project_id"] == "spaceship-engineering"

    async def test_new_project_files_the_new_chat_and_moves_the_lens(
        self, tmp_path
    ):
        # "+ new chat" inside a project row: filed there from birth, with
        # that project's plan files already in context.
        project = tmp_path / "projects" / "CareerSwitch"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/new --project CareerSwitch career packet", ui)

        assert c.session_project_id == "CareerSwitch"
        assert c.active_project_id == "CareerSwitch"
        assert c.custom_title == "career packet"
        assert c._plan_path == project / "implementation-plan.md"
        saved = json.loads(
            (c.paths.session_dir / f"{c.session_id}.json").read_text("utf-8")
        )
        assert saved["project_id"] == "CareerSwitch"

    async def test_new_inbox_stays_unfiled_inside_an_open_project(self, tmp_path):
        # "just a chat" has to survive being chosen while a project is open.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open CareerSwitch", ui)

        await c.handle_input("/new --inbox loose thought", ui)

        assert c.session_project_id == ""
        assert c.custom_title == "loose thought"

    async def test_plain_new_inherits_the_project_you_are_standing_in(
        self, tmp_path
    ):
        # Unchanged /new behaviour: no flag means "same project as this one".
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open CareerSwitch", ui)

        await c.handle_input("/new follow-up", ui)

        assert c.session_project_id == "CareerSwitch"

    async def test_new_project_rejects_an_unknown_project(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        before = c.session_id

        await c.handle_input("/new --project nope", ui)

        assert c.session_id == before  # no chat was started
        assert any("No project matched 'nope'" in text
                   for _, text in ui.room_entries)

    async def test_archiving_a_project_keeps_the_chat_filed_there(self, tmp_path):
        # Archiving promises "its folder and chats are untouched" — only the
        # lens falls back to Inbox.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open CareerSwitch", ui)

        await c.handle_input("/project archive CareerSwitch", ui)

        assert c.active_project_id == ""
        assert c.session_project_id == "CareerSwitch"

    async def test_planning_paths_follow_active_project(self, tmp_path):
        project = tmp_path / "projects" / "alpha-project"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        assert c._plan_path == tmp_path / "work" / "implementation-plan.md"
        assert c._checkpoint_path == tmp_path / "work" / "checkpoint.md"

        await c.handle_input("/project open alpha-project", ui)

        assert c._plan_path == project / "implementation-plan.md"
        assert c._checkpoint_path == project / "checkpoint.md"

    async def test_project_context_persists_in_session_payload(self, tmp_path):
        project = tmp_path / "projects" / "CareerSwitch"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project open CareerSwitch", ui)

        session_path = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        assert payload["project_id"] == "CareerSwitch"
        index_path = tmp_path / "projects" / "session-index.json"
        index = json.loads(index_path.read_text(encoding="utf-8"))
        assert {"session_id": c.session_id, "project": "CareerSwitch"} in index["sessions"]
        payload = json.loads(session_path.read_text(encoding="utf-8"))
        history = "\n".join(entry["text"] for entry in payload["room_history"])
        assert "Project context set" not in history

    async def test_project_create_makes_project_and_sets_active(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project create Space Data Centers", ui)

        project_dir = tmp_path / "projects" / "space-data-centers"
        assert project_dir.is_dir()
        assert "# Space Data Centers" in project_dir.joinpath("PROJECT.md").read_text(encoding="utf-8")
        assert c.active_project_id == "space-data-centers"
        assert ui.statuses[-1].project == "Space Data Centers"
        assert ui.project_states[-1].active_project_id == "space-data-centers"

    async def test_project_create_refuses_existing_slug(self, tmp_path):
        existing = tmp_path / "projects" / "space-data-centers"
        existing.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project create Space Data Centers", ui)

        assert c.active_project_id == ""
        assert any("already exists" in text for _, text in ui.room_entries)

    async def test_project_create_from_chat_uses_session_title(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/rename Space Data Centers", ui)

        await c.handle_input("/project create-from-chat", ui)

        assert c.active_project_id == "space-data-centers"
        assert (tmp_path / "projects" / "space-data-centers" / "PROJECT.md").exists()

    async def test_project_activate_build_copies_active_plan_to_work_files(self, tmp_path):
        project = tmp_path / "projects" / "alpha-project"
        project.mkdir(parents=True)
        project.joinpath("implementation-plan.md").write_text("project plan\n", encoding="utf-8")
        project.joinpath("checkpoint.md").write_text("project checkpoint\n", encoding="utf-8")
        work = tmp_path / "work"
        work.mkdir()
        work.joinpath("implementation-plan.md").write_text("global plan\n", encoding="utf-8")
        work.joinpath("checkpoint.md").write_text("global checkpoint\n", encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open alpha-project", ui)

        await c.handle_input("/project activate-build", ui)

        assert work.joinpath("implementation-plan.md").read_text(encoding="utf-8") == "project plan\n"
        assert work.joinpath("checkpoint.md").read_text(encoding="utf-8") == "project checkpoint\n"
        assert project.joinpath("implementation-plan.md").read_text(encoding="utf-8") == "project plan\n"
        assert any("Activated project plan for build" in text for _, text in ui.room_entries)

    async def test_project_activate_build_requires_active_project(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project activate-build", ui)

        assert any("No active project" in text for _, text in ui.room_entries)

    async def test_project_activate_build_requires_project_plan_and_checkpoint(self, tmp_path):
        project = tmp_path / "projects" / "alpha-project"
        project.mkdir(parents=True)
        project.joinpath("implementation-plan.md").write_text("project plan\n", encoding="utf-8")
        work = tmp_path / "work"
        work.mkdir()
        work.joinpath("implementation-plan.md").write_text("global plan\n", encoding="utf-8")
        work.joinpath("checkpoint.md").write_text("global checkpoint\n", encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open alpha-project", ui)

        await c.handle_input("/project activate-build", ui)

        assert work.joinpath("implementation-plan.md").read_text(encoding="utf-8") == "global plan\n"
        assert work.joinpath("checkpoint.md").read_text(encoding="utf-8") == "global checkpoint\n"
        assert any("Cannot activate build plan" in text for _, text in ui.room_entries)

    async def test_project_resume_lists_project_local_sessions(self, tmp_path):
        project = tmp_path / "projects" / "spaceship-engineering"
        session_dir = project / "sessions"
        session_dir.mkdir(parents=True)
        session_dir.joinpath("ship-session.json").write_text(json.dumps({
            "session_id": "ship-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "spaceship thesis",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "work on spaceship thesis"}],
        }), encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project open spaceship-engineering", ui)
        await c.handle_input("/resume", ui)

        listing = "\n".join(text for _, text in ui.room_entries)
        assert "Saved sessions for Spaceship Engineering" in listing
        assert "ship-session" in listing
        assert "spaceship thesis" in listing

    async def test_project_resume_is_strict_to_active_project(self, tmp_path):
        career = tmp_path / "projects" / "CareerSwitch"
        spaceship = tmp_path / "projects" / "spaceship-engineering"
        career.mkdir(parents=True)
        spaceship.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("career-session", {
            "session_id": "career-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-03T00:00:00Z",
            "title": "career packet",
            "project_id": "CareerSwitch",
            "transcript": [{"speaker": "user", "text": "career"}],
        })
        c.session_store.save("ship-session", {
            "session_id": "ship-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "ship paper",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "ship"}],
        })
        c.session_store.save("unassigned-session", {
            "session_id": "unassigned-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-04T00:00:00Z",
            "title": "global note",
            "transcript": [{"speaker": "user", "text": "global"}],
        })
        (tmp_path / "projects" / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "ship-session", "project": "CareerSwitch"},
                {"session_id": "career-session", "project": "spaceship-engineering"},
            ],
        }), encoding="utf-8")

        await c.handle_input("/project open CareerSwitch", ui)
        ui.room_entries.clear()
        await c.handle_input("/resume", ui)

        listing = "\n".join(text for _, text in ui.room_entries)
        assert "career packet" in listing
        assert "ship paper" not in listing
        assert "global note" not in listing

    async def test_project_panel_lists_chats_for_every_project(self, tmp_path):
        # Browsing must not require activating a project: the panel ships the
        # recent chats for EVERY project, so the sidebar can expand any of them.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        for session_id, project_id, title, stamp in (
            ("career-1", "CareerSwitch", "career packet", "2026-05-01T00:00:00Z"),
            ("ship-1", "spaceship-engineering", "ship paper", "2026-05-02T00:00:00Z"),
            ("ship-2", "spaceship-engineering", "ship talk", "2026-05-03T00:00:00Z"),
        ):
            c.session_store.save(session_id, {
                "session_id": session_id,
                "created_at": stamp,
                "updated_at": stamp,
                "title": title,
                "project_id": project_id,
                "transcript": [{"speaker": "user", "text": title}],
            })

        # Inbox is the active "project" — nothing is activated at all.
        assert c.active_project_id == ""
        snapshot = c.project_panel_snapshot()
        rows = {p.project_id: p for p in snapshot.projects}
        assert [s.session_id for s in rows["CareerSwitch"].sessions] == ["career-1"]
        assert rows["CareerSwitch"].session_count == 1
        ship = rows["spaceship-engineering"]
        assert ship.session_count == 2
        # newest first
        assert [s.session_id for s in ship.sessions] == ["ship-2", "ship-1"]
        assert ship.sessions[0].title == "ship talk"
        assert ship.sessions[0].updated_at == "2026-05-03T00:00:00Z"

    async def test_project_panel_shortlist_is_capped_per_project(
        self, tmp_path, monkeypatch,
    ):
        # The cap is a payload bound, not a UI taste: it is deliberately
        # large now (see PANEL_SESSION_LIMIT), so this proves the mechanism
        # with the limit patched down rather than baking a number in.
        import botference as bf
        monkeypatch.setattr(bf, "PANEL_SESSION_LIMIT", 8)
        (tmp_path / "projects" / "alpha-project").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        for i in range(12):
            session_id = f"sess-{i:02d}"
            c.session_store.save(session_id, {
                "session_id": session_id,
                "updated_at": f"2026-05-{i + 1:02d}T00:00:00Z",
                "title": f"chat {i}",
                "project_id": "alpha-project",
                "transcript": [{"speaker": "user", "text": "hi"}],
            })

        row = next(
            p for p in c.project_panel_snapshot().projects
            if p.project_id == "alpha-project"
        )
        assert row.session_count == 12          # count semantics unchanged
        assert len(row.sessions) == 8           # shortlist stays bounded

    async def test_project_panel_lists_project_local_chats_when_inactive(self, tmp_path):
        # Chats stored under projects/<id>/sessions/ show up for a project
        # that is not active, same as the globally-stored ones.
        project = tmp_path / "projects" / "spaceship-engineering"
        local = project / "sessions"
        local.mkdir(parents=True)
        (local / "local-1.json").write_text(json.dumps({
            "session_id": "local-1",
            "updated_at": "2026-05-04T00:00:00Z",
            "title": "local chat",
            "transcript": [{"speaker": "user", "text": "hi"}],
        }), encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        row = next(
            p for p in c.project_panel_snapshot().projects
            if p.project_id == "spaceship-engineering"
        )
        assert row.session_count == 1
        assert [s.session_id for s in row.sessions] == ["local-1"]
        assert row.sessions[0].title == "local chat"

    async def test_resume_opens_a_chat_from_another_project(self, tmp_path):
        # The linchpin of "click any chat and it works": a chat that belongs
        # to a project other than the active one still resumes, and the
        # active project follows the chat.
        (tmp_path / "projects" / "CareerSwitch").mkdir(parents=True)
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("ship-1", {
            "session_id": "ship-1",
            "created_at": "2026-05-02T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "ship paper",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "ship paper"}],
            "room_history": [{"speaker": "user", "text": "ship paper"}],
        })
        await c.handle_input("/project open CareerSwitch", ui)
        assert c.active_project_id == "CareerSwitch"

        await c.handle_input("/resume ship-1", ui)

        assert c.session_id == "ship-1"
        assert c.active_project_id == "spaceship-engineering"
        assert ui.statuses[-1].project == "Spaceship Engineering"
        assert any("Resumed session" in text for _, text in ui.room_entries)

    async def test_resume_restores_project_from_session_index_for_legacy_chats(
        self, tmp_path
    ):
        # Legacy chats predate payload.project_id — the panel lists them under
        # the project session-index.json records, so resuming must land there.
        (tmp_path / "projects" / "spaceship-engineering").mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (c.paths.session_dir / "legacy-1.json").write_text(json.dumps({
            "session_id": "legacy-1",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "legacy chat",
            "transcript": [{"speaker": "user", "text": "legacy chat"}],
        }), encoding="utf-8")
        (tmp_path / "projects" / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "legacy-1", "project": "spaceship-engineering"},
            ],
        }), encoding="utf-8")

        await c.handle_input("/resume legacy-1", ui)

        assert c.session_id == "legacy-1"
        assert c.active_project_id == "spaceship-engineering"

    async def test_project_panel_uses_payload_project_over_duplicate_index(self, tmp_path):
        career = tmp_path / "projects" / "CareerSwitch"
        spaceship = tmp_path / "projects" / "spaceship-engineering"
        career.mkdir(parents=True)
        spaceship.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("ship-session", {
            "session_id": "ship-session",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "ship paper",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "ship"}],
        })
        (tmp_path / "projects" / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "ship-session", "project": "CareerSwitch"},
                {"session_id": "ship-session", "project": "spaceship-engineering"},
            ],
        }), encoding="utf-8")

        c.active_project_id = "CareerSwitch"
        career_snapshot = c.project_panel_snapshot()
        career_row = next(p for p in career_snapshot.projects if p.project_id == "CareerSwitch")
        assert career_row.session_count == 0
        assert not career_row.sessions

        c.active_project_id = "spaceship-engineering"
        ship_snapshot = c.project_panel_snapshot()
        ship_row = next(p for p in ship_snapshot.projects if p.project_id == "spaceship-engineering")
        assert ship_row.session_count == 1
        assert [s.session_id for s in ship_row.sessions] == ["ship-session"]

    async def test_associate_session_moves_existing_index_entry(self, tmp_path):
        projects = tmp_path / "projects"
        projects.mkdir()
        (projects / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "abc", "project": "CareerSwitch"},
                {"session_id": "other", "project": "CareerSwitch"},
                {"session_id": "abc", "project": "spaceship-engineering"},
            ],
        }), encoding="utf-8")
        store = ProjectStore(tmp_path)

        store.associate_session("my-obsidian-wiki", "abc")

        data = json.loads((projects / "session-index.json").read_text(encoding="utf-8"))
        assert data["sessions"] == [
            {"session_id": "other", "project": "CareerSwitch"},
            {"session_id": "abc", "project": "my-obsidian-wiki"},
        ]
        assert store.session_index_map()["abc"] == "my-obsidian-wiki"

    async def test_panel_counts_session_by_payload_project_id(self, tmp_path):
        # A legacy session that knows its project via payload.project_id but
        # was never registered in session-index.json should still count to
        # the project — not Inbox.
        project = tmp_path / "projects" / "spaceship-engineering"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        session_file = c.paths.session_dir / "legacy-session.json"
        session_file.write_text(json.dumps({
            "session_id": "legacy-session",
            "project_id": "spaceship-engineering",
            "transcript": [{"speaker": "user", "text": "hi"}],
            "updated_at": "2026-05-01T00:00:00Z",
        }), encoding="utf-8")

        snapshot = c.project_panel_snapshot()
        ship = next(p for p in snapshot.projects if p.project_id == "spaceship-engineering")
        assert ship.session_count == 1
        # The current controller's own (still-empty) session should not
        # inflate Inbox — we filter entry_count < 1 sessions.
        assert snapshot.inbox_session_count == 0

    async def test_panel_always_lists_the_active_session(self, tmp_path, monkeypatch):
        # The active chat must survive the recency shortlist: web frontends
        # confirm a /resume by finding the active flag in the panel rows, so
        # an active session older than the newest PANEL_SESSION_LIMIT chats
        # must still be listed (and flagged) rather than truncated away.
        #
        # The limit is patched down rather than taken as-is: the shipped
        # value is deliberately large (see PANEL_SESSION_LIMIT), and this
        # test is about the append, not about the number.
        import botference as bf
        monkeypatch.setattr(bf, "PANEL_SESSION_LIMIT", 8)
        project = tmp_path / "projects" / "plugin-pages"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        for i in range(bf.PANEL_SESSION_LIMIT + 1):
            (c.paths.session_dir / f"chat-{i}.json").write_text(json.dumps({
                "session_id": f"chat-{i}",
                "project_id": "plugin-pages",
                "transcript": [{"speaker": "user", "text": "hi"}],
                # chat-0 is the oldest — the one the shortlist would drop
                "updated_at": f"2026-05-{i + 1:02d}T00:00:00Z",
            }), encoding="utf-8")
        c.session_id = "chat-0"

        snapshot = c.project_panel_snapshot()
        rows = next(
            p for p in snapshot.projects if p.project_id == "plugin-pages"
        ).sessions
        active = [s for s in rows if s.active]
        assert [s.session_id for s in active] == ["chat-0"]
        assert len(rows) == bf.PANEL_SESSION_LIMIT + 1

    async def test_panel_inbox_count_skips_empty_sessions(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        # Empty transcript → should not count.
        (c.paths.session_dir / "empty.json").write_text(json.dumps({
            "session_id": "empty",
            "transcript": [],
        }), encoding="utf-8")
        # One-entry transcript → should count.
        (c.paths.session_dir / "one.json").write_text(json.dumps({
            "session_id": "one",
            "transcript": [{"speaker": "user", "text": "hello"}],
        }), encoding="utf-8")

        snapshot = c.project_panel_snapshot()
        assert snapshot.inbox_session_count == 1

    async def test_panel_inbox_lists_recent_sessions_newest_first(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        old = c.paths.session_dir / "old.json"
        old.write_text(json.dumps({
            "session_id": "old",
            "transcript": [{"speaker": "user", "text": "hi"}],
            "updated_at": "2026-05-01T00:00:00Z",
        }), encoding="utf-8")
        new = c.paths.session_dir / "new.json"
        new.write_text(json.dumps({
            "session_id": "new",
            "transcript": [{"speaker": "user", "text": "hi"}],
            "updated_at": "2026-05-02T00:00:00Z",
        }), encoding="utf-8")
        os.utime(old, (1_000_000, 1_000_000))
        os.utime(new, (2_000_000, 2_000_000))

        snapshot = c.project_panel_snapshot()
        assert [s.session_id for s in snapshot.inbox_sessions] == ["new", "old"]
        assert snapshot.inbox_sessions[0].title
        assert snapshot.inbox_sessions[0].updated_at == "2026-05-02T00:00:00Z"

    async def test_panel_metadata_index_is_persisted(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (c.paths.session_dir / "alpha.json").write_text(json.dumps({
            "session_id": "alpha",
            "transcript": [{"speaker": "user", "text": "hi"}],
            "updated_at": "2026-05-02T00:00:00Z",
        }), encoding="utf-8")

        c.project_panel_snapshot()
        index_path = c.paths.session_dir / ".metadata-index.json"
        assert index_path.exists()
        data = json.loads(index_path.read_text(encoding="utf-8"))
        assert "alpha" in data["entries"]
        assert data["entries"]["alpha"]["entry_count"] == 1

    async def test_panel_metadata_index_persists_title_and_created_at(self, tmp_path):
        # The index must carry enough information that the project panel can
        # shortlist active-project sessions without re-reading session JSONs.
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (c.paths.session_dir / "alpha.json").write_text(json.dumps({
            "session_id": "alpha",
            "created_at": "2026-05-01T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "title": "hello there",
            "transcript": [{"speaker": "user", "text": "hello there"}],
        }), encoding="utf-8")

        c.project_panel_snapshot()
        index_path = c.paths.session_dir / ".metadata-index.json"
        data = json.loads(index_path.read_text(encoding="utf-8"))
        entry = data["entries"]["alpha"]
        assert entry["title"] == "hello there"
        assert entry["created_at"] == "2026-05-01T00:00:00Z"

    async def test_panel_metadata_index_backfills_old_entries_without_title(self, tmp_path):
        # An index written before the title/created_at fields existed must
        # still load, and the entry should be reparsed once so subsequent
        # launches can build summaries from the cache alone.
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        session_file = c.paths.session_dir / "legacy.json"
        session_file.write_text(json.dumps({
            "session_id": "legacy",
            "created_at": "2026-04-30T00:00:00Z",
            "updated_at": "2026-05-02T00:00:00Z",
            "transcript": [{"speaker": "user", "text": "look ma no title field"}],
        }), encoding="utf-8")
        real_mtime = session_file.stat().st_mtime
        index_path = c.paths.session_dir / ".metadata-index.json"
        index_path.write_text(json.dumps({
            "version": 1,
            "entries": {
                "legacy": {
                    "mtime": real_mtime,
                    "project_id": "",
                    "entry_count": 1,
                    "updated_at": "2026-05-02T00:00:00Z",
                    # No title / created_at — pre-upgrade schema.
                },
            },
        }), encoding="utf-8")

        c.project_panel_snapshot()

        persisted = json.loads(index_path.read_text(encoding="utf-8"))
        backfilled = persisted["entries"]["legacy"]
        assert backfilled["title"] == "look ma no title field"
        assert backfilled["created_at"] == "2026-04-30T00:00:00Z"

    async def test_panel_active_sessions_built_from_metadata_cache(self, tmp_path):
        # Regression: the active-project shortlist must come from the metadata
        # index + session-index.json, NOT from re-parsing global session JSONs.
        # We prove this by populating the cache so the shortlist already knows
        # everything it needs, then ensuring the on-disk session files would
        # fail any json.loads() — if the code path tried to read them, the
        # rows would vanish (or worse, raise).
        import os

        project = tmp_path / "projects" / "alpha-project"
        project.mkdir(parents=True)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        session_dir = c.paths.session_dir
        session_dir.mkdir(parents=True, exist_ok=True)

        cache_mtimes = {"sess-a": 1000.0, "sess-b": 2000.0, "sess-c": 3000.0}
        # The files on disk are intentionally invalid JSON — any reparse
        # would silently drop them from the index and break the assertions
        # below. Their mtimes are pinned to match the cache so the metadata
        # index treats them as already-known.
        for sid, mtime in cache_mtimes.items():
            path = session_dir / f"{sid}.json"
            path.write_text("THIS IS NOT VALID JSON", encoding="utf-8")
            os.utime(path, (mtime, mtime))

        # An unrelated invalid file should be ignored entirely.
        (session_dir / "garbage.json").write_text(
            "also not json", encoding="utf-8"
        )

        # Membership: sess-a/sess-b carry project_id in cache.
        # sess-c is "legacy" — empty project_id in cache, project comes from
        # session-index.json fallback.
        index_path = session_dir / ".metadata-index.json"
        index_path.write_text(json.dumps({
            "version": 1,
            "entries": {
                "sess-a": {
                    "mtime": cache_mtimes["sess-a"],
                    "project_id": "alpha-project",
                    "entry_count": 2,
                    "updated_at": "2026-05-01T00:00:00Z",
                    "title": "alpha first chat",
                    "created_at": "2026-05-01T00:00:00Z",
                },
                "sess-b": {
                    "mtime": cache_mtimes["sess-b"],
                    "project_id": "alpha-project",
                    "entry_count": 3,
                    "updated_at": "2026-05-02T00:00:00Z",
                    "title": "alpha second chat",
                    "created_at": "2026-05-02T00:00:00Z",
                },
                "sess-c": {
                    "mtime": cache_mtimes["sess-c"],
                    "project_id": "",  # legacy session with no payload project_id
                    "entry_count": 1,
                    "updated_at": "2026-05-03T00:00:00Z",
                    "title": "alpha third chat",
                    "created_at": "2026-05-03T00:00:00Z",
                },
                # Empty transcript: must be filtered out of both count + list.
                "sess-empty": {
                    "mtime": 4000.0,
                    "project_id": "alpha-project",
                    "entry_count": 0,
                    "updated_at": "2026-05-04T00:00:00Z",
                    "title": "",
                    "created_at": "",
                },
                # Different project: must not appear in alpha-project's rows.
                "other-proj-session": {
                    "mtime": 5000.0,
                    "project_id": "other-project",
                    "entry_count": 2,
                    "updated_at": "2026-05-05T00:00:00Z",
                    "title": "unrelated",
                    "created_at": "2026-05-05T00:00:00Z",
                },
            },
        }), encoding="utf-8")
        # sess-empty / other-proj-session don't need backing files; the
        # metadata index reaper only deletes cache rows for files that have
        # been removed AND were previously known, and these have valid cache
        # entries that the glob walk simply won't see — but the post-walk
        # reap drops cache entries whose files are missing, so we add stubs
        # with matching mtimes to keep them.
        for sid, mtime in (
            ("sess-empty", 4000.0),
            ("other-proj-session", 5000.0),
        ):
            path = session_dir / f"{sid}.json"
            path.write_text("ALSO NOT JSON", encoding="utf-8")
            os.utime(path, (mtime, mtime))

        # session-index.json supplies sess-c's project (legacy fallback).
        (tmp_path / "projects" / "session-index.json").write_text(json.dumps({
            "version": 1,
            "sessions": [
                {"session_id": "sess-c", "project": "alpha-project"},
            ],
        }), encoding="utf-8")

        c.active_project_id = "alpha-project"
        snapshot = c.project_panel_snapshot()
        row = next(
            p for p in snapshot.projects if p.project_id == "alpha-project"
        )
        # sess-empty filtered, other-proj-session excluded by membership.
        assert row.session_count == 3
        # Sorted by metadata mtime descending: sess-c (3000), sess-b (2000),
        # sess-a (1000).
        assert [s.session_id for s in row.sessions] == [
            "sess-c", "sess-b", "sess-a",
        ]
        assert row.sessions[0].title == "alpha third chat"
        assert row.sessions[0].updated_at == "2026-05-03T00:00:00Z"
        assert row.sessions[1].title == "alpha second chat"
        assert row.sessions[2].title == "alpha first chat"

    async def test_draft_without_prior_session(self, tmp_path):
        """Bootstraps lead and reviewer sessions before drafting."""
        c, claude, codex, ui = _make_botference(
            codex_responses=[
                _ok("codex bootstrapped"),
                _ok("**Thread:** demo\n\n# Draft here"),
                _ok("**Thread:** demo\n\n# Draft revised"),
            ],
            claude_responses=[
                _ok("claude bootstrapped"),
                _ok("# Review\n\nNeeds one tweak."),
            ],
            tmp_path=tmp_path,
        )
        c.lead = "@codex"
        await c.handle_input("/draft 1", ui)
        assert len(codex.send_calls) == 1
        assert len(claude.send_calls) == 1
        assert len(codex.resume_calls) == 2
        assert (tmp_path / "work" / "implementation-plan.md").read_text() == (
            "**Thread:** demo\n\n# Draft revised\n"
        )


# ── concurrent writers: several processes share one workspace ──
#
# The Ink TUI and the web council (one bridge process per open chat) all run
# their own Botference → SessionStore → ProjectStore against the same work
# dir. Every one of them read-modify-writes the SAME shared index files.
# These tests stand in two stores/controllers up where two processes would be.


def _chat_payload(session_id: str, project_id: str, text: str,
                  updated: str = "2026-07-28T00:00:00Z") -> dict:
    return {
        "session_id": session_id,
        "created_at": "2026-07-01T00:00:00Z",
        "updated_at": updated,
        "title": text,
        "project_id": project_id,
        "transcript": [{"speaker": "user", "text": text}],
    }


class TestConcurrentWorkspaceWriters:
    def _two_stores(self, tmp_path):
        from session_store import SessionStore
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        other = SessionStore(c.paths)
        # Both processes have already rendered a panel, so both hold a
        # metadata cache — the state that used to get dumped over the shared
        # index wholesale.
        c.session_store.metadata_index()
        other.metadata_index()
        return c.session_store, other, c.paths

    def _index_entries(self, paths) -> dict:
        raw = (paths.session_dir / ".metadata-index.json").read_text(encoding="utf-8")
        return json.loads(raw)["entries"]

    def test_save_keeps_another_processes_index_row(self, tmp_path):
        # Process B files a rockets chat; process A then saves its own chat.
        # A must not blow B's row out of the shared index.
        store_a, store_b, paths = self._two_stores(tmp_path)
        store_b.save("rockets", _chat_payload("rockets", "space-rockets", "plot rockets"))
        store_a.save("health", _chat_payload("health", "health-and-fitness", "gym plan"))

        entries = self._index_entries(paths)
        assert set(entries) >= {"rockets", "health"}
        assert entries["rockets"]["project_id"] == "space-rockets"
        assert entries["health"]["project_id"] == "health-and-fitness"

    def test_save_never_resurrects_a_stale_project_id(self, tmp_path):
        # A cached the rockets chat while it was still in Inbox. B moves it to
        # the rockets project. A's next save must not republish its stale row.
        store_a, store_b, paths = self._two_stores(tmp_path)
        store_b.save("rockets", _chat_payload("rockets", "", "plot rockets"))
        store_a.metadata_index()
        store_b.save("rockets", _chat_payload(
            "rockets", "space-rockets", "plot rockets", "2026-07-28T01:00:00Z"))

        store_a.save("health", _chat_payload("health", "health-and-fitness", "gym plan"))

        assert self._index_entries(paths)["rockets"]["project_id"] == "space-rockets"

    def test_index_row_never_pins_a_competing_writers_mtime(self, tmp_path, monkeypatch):
        # The chat is open in two processes. A's save is overtaken by B's, so
        # A's row describes data that is no longer on disk. It must record the
        # mtime of the bytes A actually wrote, so the row loses the merge (and
        # would be re-parsed anyway) instead of masquerading as current.
        import session_store as ss
        store_a, store_b, paths = self._two_stores(tmp_path)
        raced = {"done": False}
        real_write = ss.atomic_write_json

        def racing_write(path, payload, **kwargs):
            mtime = real_write(path, payload, **kwargs)
            if not raced["done"] and payload.get("project_id") == "health-and-fitness":
                raced["done"] = True
                store_b.save("shared", _chat_payload(
                    "shared", "space-rockets", "plot rockets", "2026-07-28T02:00:00Z"))
            return mtime

        monkeypatch.setattr(ss, "atomic_write_json", racing_write)
        store_a.save("shared", _chat_payload("shared", "health-and-fitness", "gym plan"))
        monkeypatch.undo()

        assert raced["done"]
        from session_store import SessionStore
        fresh = SessionStore(paths)  # a newly spawned bridge process
        assert fresh.metadata_index()["shared"].project_id == "space-rockets"

    def test_panel_never_files_a_chat_under_a_stale_project(self, tmp_path, monkeypatch):
        # End-to-end version of the user-visible bug: a rockets chat listed
        # under Health & Fitness because a second process pinned its own stale
        # metadata row to the winning writer's mtime.
        import session_store as ss
        (tmp_path / "projects" / "health-and-fitness").mkdir(parents=True)
        (tmp_path / "projects" / "space-rockets").mkdir(parents=True)
        tui, _, _, _ = _make_botference(tmp_path=tmp_path)
        web, _, _, _ = _make_botference(tmp_path=tmp_path)
        tui.project_panel_snapshot()
        web.project_panel_snapshot()

        raced = {"done": False}
        real_write = ss.atomic_write_json

        def racing_write(path, payload, **kwargs):
            mtime = real_write(path, payload, **kwargs)
            if not raced["done"] and payload.get("project_id") == "health-and-fitness":
                raced["done"] = True
                web.session_store.save("shared", _chat_payload(
                    "shared", "space-rockets", "plot space rockets",
                    "2026-07-28T02:00:00Z"))
            return mtime

        monkeypatch.setattr(ss, "atomic_write_json", racing_write)
        tui.session_store.save("shared", _chat_payload(
            "shared", "health-and-fitness", "gym plan"))
        monkeypatch.undo()

        panel, _, _, _ = _make_botference(tmp_path=tmp_path)  # fresh process
        panel.active_project_id = "space-rockets"
        snapshot = panel.project_panel_snapshot()
        rockets = next(p for p in snapshot.projects if p.project_id == "space-rockets")
        health = next(p for p in snapshot.projects if p.project_id == "health-and-fitness")
        assert [s.session_id for s in rockets.sessions] == ["shared"]
        assert rockets.session_count == 1
        assert health.session_count == 0

    def test_two_controllers_keep_each_chat_in_its_own_project(self, tmp_path):
        # Interleaved saves from two processes, then both panels are asked for
        # the truth. Neither may lose or misfile the other's chat.
        (tmp_path / "projects" / "health-and-fitness").mkdir(parents=True)
        (tmp_path / "projects" / "space-rockets").mkdir(parents=True)
        one, _, _, _ = _make_botference(tmp_path=tmp_path)
        two, _, _, _ = _make_botference(tmp_path=tmp_path)
        one.active_project_id = "health-and-fitness"
        two.active_project_id = "space-rockets"
        one.project_panel_snapshot()
        two.project_panel_snapshot()

        for turn in range(3):
            one.session_store.save("health", _chat_payload(
                "health", "health-and-fitness", "gym plan",
                f"2026-07-28T0{turn}:00:00Z"))
            one.project_store.associate_session("health-and-fitness", "health")
            two.session_store.save("rockets", _chat_payload(
                "rockets", "space-rockets", "plot space rockets",
                f"2026-07-28T0{turn}:00:00Z"))
            two.project_store.associate_session("space-rockets", "rockets")

        health_panel = one.project_panel_snapshot()
        rockets_panel = two.project_panel_snapshot()
        health = next(p for p in health_panel.projects
                      if p.project_id == "health-and-fitness")
        rockets = next(p for p in rockets_panel.projects
                       if p.project_id == "space-rockets")
        assert [s.session_id for s in health.sessions] == ["health"]
        assert [s.session_id for s in rockets.sessions] == ["rockets"]
        assert health.session_count == 1
        assert rockets.session_count == 1
        assert health_panel.inbox_session_count == 0
        assert one.project_store.session_index_map() == {
            "health": "health-and-fitness", "rockets": "space-rockets",
        }

    def test_concurrent_association_writers_keep_every_project(self, tmp_path, monkeypatch):
        # Two processes file different chats at the same time. A plain
        # read-modify-write drops whichever association was read first.
        import threading
        import time as _time
        import project_store as ps_module

        (tmp_path / "projects" / "health-and-fitness").mkdir(parents=True)
        (tmp_path / "projects" / "space-rockets").mkdir(parents=True)
        real_load = ps_module._load_json

        def slow_load(path):
            data = real_load(path)
            if path.name == "session-index.json":
                _time.sleep(0.05)  # widen the read-modify-write window
            return data

        monkeypatch.setattr(ps_module, "_load_json", slow_load)

        def file_chat(project_id, session_id):
            ProjectStore(tmp_path).associate_session(project_id, session_id)

        threads = [
            threading.Thread(target=file_chat, args=("health-and-fitness", "health")),
            threading.Thread(target=file_chat, args=("space-rockets", "rockets")),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)

        monkeypatch.undo()
        assert ProjectStore(tmp_path).session_index_map() == {
            "health": "health-and-fitness", "rockets": "space-rockets",
        }

    def test_a_filed_chat_survives_other_processes_churn(self, tmp_path):
        # A chat filed once with /project assign is never written again, so
        # nothing repairs it: every concurrent association was a chance to
        # delete it. It has to still be filed when the churn stops.
        import threading

        (tmp_path / "projects" / "filed-away").mkdir(parents=True)
        ProjectStore(tmp_path).associate_session("filed-away", "orphan")

        def churn(index):
            store = ProjectStore(tmp_path)
            for turn in range(40):
                store.associate_session(f"project-{index}", f"chat-{index}-{turn}")

        threads = [threading.Thread(target=churn, args=(i,)) for i in range(3)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=30)

        mapping = ProjectStore(tmp_path).session_index_map()
        assert mapping.get("orphan") == "filed-away"
        assert len(mapping) == 121

    def test_session_index_write_is_atomic_for_concurrent_readers(self, tmp_path):
        # A reader mid-write used to parse a truncated file, see no
        # associations at all, and paint every chat into Inbox.
        import threading

        store = ProjectStore(tmp_path)
        for index in range(400):
            store.associate_session(f"project-{index % 8}", f"session-{index}")
        baseline = len(store.session_index_map())
        assert baseline == 400

        observed: list[int] = []
        stop = threading.Event()

        def reader():
            while not stop.is_set():
                observed.append(len(ProjectStore(tmp_path).session_index_map()))

        thread = threading.Thread(target=reader)
        thread.start()
        try:
            for index in range(60):
                store.associate_session("project-9", f"session-{index}")
        finally:
            stop.set()
            thread.join(timeout=10)

        assert observed, "reader never sampled the index"
        assert min(observed) == baseline

    def test_prune_empty_drops_pruned_rows_from_the_shared_index(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        stale = c.paths.session_dir / "corpse.json"
        stale.write_text(json.dumps({"session_id": "corpse", "transcript": []}),
                         encoding="utf-8")
        c.session_store.save("live", _chat_payload("live", "", "still here"))
        c.session_store.metadata_index()
        assert "corpse" in self._index_entries(c.paths)
        os.utime(stale, (1_600_000_000, 1_600_000_000))

        assert c.session_store.prune_empty() == 1

        entries = self._index_entries(c.paths)
        assert "corpse" not in entries
        assert "live" in entries

    def test_panel_counts_a_chat_once_when_it_is_in_two_session_dirs(self, tmp_path):
        # The same chat reachable from the global store AND a project-local
        # sessions/ dir is one chat, not two rows and not a count of 2.
        project = tmp_path / "projects" / "space-rockets"
        (project / "sessions").mkdir(parents=True)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        payload = _chat_payload("rockets", "space-rockets", "plot space rockets")
        c.session_store.save("rockets", payload)
        (project / "sessions" / "rockets.json").write_text(
            json.dumps(payload), encoding="utf-8")

        c.active_project_id = "space-rockets"
        snapshot = c.project_panel_snapshot()
        rockets = next(p for p in snapshot.projects if p.project_id == "space-rockets")
        assert rockets.session_count == 1
        assert [s.session_id for s in rockets.sessions] == ["rockets"]


# ── StatusSnapshot integration ────────────────────────────


class TestBotferenceStatusSnapshot:
    def test_initial_snapshot(self):
        c, _, _, _ = _make_botference()
        snap = c.status_snapshot()
        assert snap.mode is RoomMode.PUBLIC
        assert snap.lead == "auto"
        assert snap.route == "@all"
        assert snap.claude_percent is None
        assert snap.codex_percent is None
        assert snap.claude_tokens is None
        assert snap.codex_tokens is None
        assert snap.claude_window is None
        assert snap.codex_window is None

    @pytest.mark.asyncio
    async def test_snapshot_updates_after_message(self):
        c, _, _, ui = _make_botference(claude_responses=[_ok("hi")])
        await c.handle_input("@claude hello", ui)
        snap = c.status_snapshot()
        assert snap.claude_percent is not None
        assert snap.route == "@claude"


# ── Regression: late-join transcript backfill (bug 2) ─────


@pytest.mark.asyncio
class TestLateJoinBackfill:
    async def test_codex_sees_prior_claude_discussion(self):
        """After several @claude turns, first @codex gets transcript backfill."""
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("claude turn 1"), _ok("claude turn 2")],
            codex_responses=[_ok("codex first reply")],
        )
        await c.handle_input("@claude first question", ui)
        await c.handle_input("follow up", ui)
        # Now switch to codex — first time it's being initialized
        await c.handle_input("@codex what do you think?", ui)
        # Codex's send() should have received transcript backfill
        assert len(codex.send_calls) == 1
        init_prompt = codex.send_calls[0]
        assert "claude turn 1" in init_prompt
        assert "first question" in init_prompt

# ── Regression: no duplicate user message on resume (bug 3) ──


@pytest.mark.asyncio
class TestNoDuplicateUserMessage:
    async def test_resume_context_does_not_duplicate_user_entry(self):
        """On resume, context_since should not re-inject the user message."""
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("first"), _ok("second")],
        )
        # First turn — initializes claude
        await c.handle_input("@claude hello", ui)
        # Second turn — resumes claude
        await c.handle_input("follow up question", ui)
        resume_ctx = claude.resume_calls[0]
        # The user message "follow up question" should appear exactly once
        count = resume_ctx.count("follow up question")
        assert count == 1, (
            f"User message appeared {count} times in resume context "
            f"(expected 1):\n{resume_ctx}"
        )


# ── _update_pct passes resp to codex (task 3) ────────────


from unittest.mock import MagicMock


class TestContextPercentUpdate:
    def test_update_pct_stores_codex_tokens_and_raw_percent(self):
        """_update_pct("codex", resp) stores raw tokens, window, and % of window."""
        c, claude, codex, ui = _make_botference()
        resp = AdapterResponse(
            text="test", input_tokens=50000, output_tokens=5000,
            tool_result_tokens_estimate=1000, context_window=200000,
        )
        codex.context_percent = MagicMock(return_value=42.0)
        codex.context_tokens = MagicMock(return_value=50000)
        c._update_pct("codex", resp)
        codex.context_percent.assert_called_once_with(resp)
        codex.context_tokens.assert_called_once_with(resp)
        assert c._codex_tokens == 50000
        assert c._codex_window == 200000
        assert c._codex_pct == pytest.approx(25.0)  # 50000/200000*100

    def test_update_pct_stores_claude_tokens_and_raw_percent(self):
        """_update_pct("claude", resp) stores raw tokens, window, and % of window."""
        c, claude, codex, ui = _make_botference()
        resp = AdapterResponse(
            text="test", input_tokens=50000, output_tokens=5000,
            tool_result_tokens_estimate=1000, context_window=1000000,
        )
        claude.context_percent = MagicMock(return_value=30.0)
        claude.context_tokens = MagicMock(return_value=100000)
        c._update_pct("claude", resp)
        claude.context_percent.assert_called_once_with(resp)
        claude.context_tokens.assert_called_once_with(resp)
        assert c._claude_tokens == 100000
        assert c._claude_window == 1000000
        assert c._claude_pct == pytest.approx(10.0)  # 100000/1000000*100


# ── /help text regression ────────────────────────────────


class TestHelpText:
    def test_help_explains_context_display(self):
        """Help text must explain context shows occupancy / window."""
        c, claude, codex, ui = _make_botference()
        c._show_help(ui)
        help_text = " ".join(text for _, text in ui.room_entries)
        assert "occupancy" in help_text.lower() or "context" in help_text.lower()

    def test_help_documents_relay(self):
        """Help text must mention /relay and /tag alias."""
        c, claude, codex, ui = _make_botference()
        c._show_help(ui)
        help_text = " ".join(text for _, text in ui.room_entries)
        assert "/relay" in help_text
        assert "/tag" in help_text
        assert "/compact @claude" in help_text
        assert "/goal @claude" in help_text


@pytest.mark.asyncio
class TestNativeHarnessCommands:
    async def test_compact_sends_native_command_to_interactive_claude(self):
        c, _, _, ui = _make_botference()
        claude = NativeCommandAdapter([_ok("sent compact")])
        c.claude = claude

        await c.handle_input("/compact @claude keep current plan", ui)

        assert claude.native_commands == ["/compact keep current plan"]
        assert any("sent compact" in text for _, text in ui.room_entries)

    async def test_goal_sends_native_command_to_interactive_claude(self):
        c, _, _, ui = _make_botference()
        claude = NativeCommandAdapter([_ok("sent goal")])
        c.claude = claude

        await c.handle_input("/goal @claude make startup faster", ui)

        assert claude.native_commands == ["/goal make startup faster"]

    async def test_native_claude_command_requires_interactive_adapter(self):
        c, _, _, ui = _make_botference()

        await c.handle_input("/compact @claude", ui)

        system_text = " ".join(
            text for speaker, text in ui.room_entries if speaker == "system"
        )
        assert "--claude-interactive" in system_text

    async def test_native_codex_command_rejects_exec_transport(self):
        c, _, _, ui = _make_botference()

        await c.handle_input("/compact @codex", ui)

        system_text = " ".join(
            text for speaker, text in ui.room_entries if speaker == "system"
        )
        assert "codex exec" in system_text

    async def test_native_command_without_target_shows_usage(self):
        c, _, _, ui = _make_botference()

        await c.handle_input("/goal make startup faster", ui)

        system_text = " ".join(
            text for speaker, text in ui.room_entries if speaker == "system"
        )
        assert "Usage: /compact @claude" in system_text


# ── First-turn over-limit warning (task 4) ────────────────


@pytest.mark.asyncio
class TestContextWarnings:
    async def test_first_turn_over_limit_emits_warning_for_codex(self):
        """First @codex turn with context_percent > 100% emits a one-time warning."""
        c, claude, codex, ui = _make_botference(
            codex_responses=[_ok("codex turn 1"), _ok("codex turn 2")],
        )
        codex.context_percent = MagicMock(return_value=153.0)
        codex.context_tokens = MagicMock(return_value=50000)
        await c.handle_input("@codex hello", ui)
        # Should have one system warning about context
        warnings = [
            t for s, t in ui.room_entries
            if s == "system" and "consider yielding" in t.lower()
        ]
        assert len(warnings) == 1
        # Second turn should NOT emit another warning
        await c.handle_input("follow up", ui)
        warnings_after = [
            t for s, t in ui.room_entries
            if s == "system" and "consider yielding" in t.lower()
        ]
        assert len(warnings_after) == 1  # still just one

    async def test_warning_mentions_yield_threshold_and_sets_status(self):
        c, claude, codex, ui = _make_botference(
            codex_responses=[_ok("codex turn 1", context_window=272_000)],
        )
        # This test is about the yield-threshold warning; 85% occupancy would
        # otherwise trigger a real auto-relay (whose restart re-warns under the
        # constant-token mock), so isolate that behavior out.
        c.auto_relay = False
        codex.context_percent = MagicMock(return_value=153.0)
        codex.context_tokens = MagicMock(return_value=231_768)

        await c.handle_input("@codex hello", ui)

        warnings = [
            t for s, t in ui.room_entries
            if s == "system" and "consider yielding" in t.lower()
        ]
        assert len(warnings) == 1
        assert "231,768 / 272,000" in warnings[0]
        assert "85% of window" in warnings[0]
        assert "yield threshold" in warnings[0].lower()
        assert ui.statuses[-1].codex_percent == pytest.approx(85.2088235294)


@pytest.mark.asyncio
class TestContextStatusRefresh:
    async def test_free_form_thread_updates_status_each_turn(self):
        to_codex = (
            'Turn text\n{"status": "continuing", "next": "@codex", '
            '"summary": "discussing"}'
        )
        to_claude = (
            'Turn text\n{"status": "continuing", "next": "@claude", '
            '"summary": "discussing"}'
        )
        done = (
            'Turn text\n{"status": "converged", "next": "@user", '
            '"summary": "done"}'
        )
        c, _, _, ui = _make_botference(
            claude_responses=[
                _ok(to_codex, context_window=1_000_000),
                _ok(done, context_window=1_000_000),
            ],
            codex_responses=[
                _ok(to_claude, context_window=272_000),
            ],
        )

        await c.handle_input("@claude Architecture choice?", ui)

        # Seeding turn + 2 cascade turns each refresh the status line.
        assert len(ui.statuses) >= 3




# ── Initial prompt section framing ────────────────────────


class TestInitialPromptSections:
    def test_build_initial_prompt_omits_empty_system_and_task_blocks(self):
        """With empty system_prompt and task, the section headers must be absent."""
        claude = MockAdapter()
        codex = MockAdapter()
        c = Botference(claude=claude, codex=codex, system_prompt="", task="")
        prompt = c._build_initial_prompt("claude")
        # Room preamble and room history should still be present
        assert "shared planning room" in prompt
        assert "--- Room History ---" in prompt
        # Empty-content sections must be omitted entirely
        assert "--- System Prompt ---" not in prompt
        assert "--- Task ---" not in prompt

    def test_build_initial_prompt_includes_non_empty_sections(self):
        """With non-empty system_prompt and task, the section headers must appear."""
        claude = MockAdapter()
        codex = MockAdapter()
        c = Botference(claude=claude, codex=codex,
                    system_prompt="Plan an app", task="Build a thing")
        prompt = c._build_initial_prompt("claude")
        assert "--- System Prompt ---" in prompt
        assert "Plan an app" in prompt
        assert "--- Task ---" in prompt
        assert "Build a thing" in prompt

    def test_build_initial_prompt_includes_project_skills(self, tmp_path):
        skill_dir = tmp_path / ".agents" / "skills" / "grill-me"
        skill_dir.mkdir(parents=True)
        skill_path = skill_dir / "SKILL.md"
        skill_path.write_text(
            "---\n"
            "name: grill-me\n"
            "description: Stress-test a plan.\n"
            "---\n",
            encoding="utf-8",
        )
        work_dir = tmp_path / "work"
        work_dir.mkdir()
        archive_dir = tmp_path / "archive"
        archive_dir.mkdir()
        paths = BotferencePaths(
            botference_home=tmp_path,
            project_root=tmp_path,
            project_dir=tmp_path,
            work_dir=work_dir,
            build_dir=tmp_path,
            archive_dir=archive_dir,
        )
        c = Botference(
            claude=MockAdapter(),
            codex=MockAdapter(),
            system_prompt="",
            task="",
            paths=paths,
        )

        prompt = c._build_initial_prompt("codex")

        assert "--- Project Skills ---" in prompt
        assert "grill-me: Stress-test a plan." in prompt
        assert str(skill_path.resolve()) in prompt


# ── CLI planning mode routing (lib/config.sh) ────────────


import subprocess


def _shell_parse_loop_args(*args: str) -> dict[str, str]:
    """Source lib/config.sh and return vars after parse_loop_args."""
    script_dir = Path(__file__).resolve().parent.parent / "lib"
    cmd = (
        f'source "{script_dir}/config.sh" && '
        f'parse_loop_args {" ".join(args)} && '
        'echo "LOOP_MODE=$LOOP_MODE" && '
        'echo "PROMPT_FILE=$PROMPT_FILE" && '
        'echo "BOTFERENCE_MODE=$BOTFERENCE_MODE" && '
        'echo "UI_MODE=$UI_MODE" && '
        'echo "CLAUDE_TRANSPORT=$CLAUDE_TRANSPORT" && '
        'echo "INIT_PROFILE=$INIT_PROFILE" && '
        'echo "BOTFERENCE_PROJECT_DIR_NAME=$BOTFERENCE_PROJECT_DIR_NAME"'
    )
    result = subprocess.run(
        ["bash", "-c", cmd],
        capture_output=True, text=True, timeout=5,
    )
    assert result.returncode == 0, f"Shell failed: {result.stderr}"
    out = {}
    for line in result.stdout.strip().splitlines():
        k, _, v = line.partition("=")
        out[k] = v
    return out


def _shell_eval_config(*args: str) -> dict[str, str]:
    """Source lib/config.sh, parse args, and inspect shell helper outputs."""
    script_dir = Path(__file__).resolve().parent.parent / "lib"
    cmd = (
        f'source "{script_dir}/config.sh" && '
        f'parse_loop_args {" ".join(args)} && '
        'echo "INTERACTIVE_PLAN=$(is_interactive_plan_mode && echo true || echo false)"'
    )
    result = subprocess.run(
        ["bash", "-c", cmd],
        capture_output=True, text=True, timeout=5,
    )
    assert result.returncode == 0, f"Shell failed: {result.stderr}"
    out = {}
    for line in result.stdout.strip().splitlines():
        k, _, v = line.partition("=")
        out[k] = v
    return out


def _shell_human_review_gate(mode: str, tmp_path: Path) -> str:
    """Return whether a pending human review file gates a loop mode."""
    repo_root = Path(__file__).resolve().parent.parent
    review_file = tmp_path / "HUMAN_REVIEW_NEEDED.md"
    review_file.write_text("# Human Review Needed\n\nPlease inspect this.\n", encoding="utf-8")
    cmd = (
        f'source "{repo_root / "lib" / "post-run.sh"}" && '
        'if human_review_gate_pending "$MODE" "$REVIEW_FILE" "$TEMPLATE_FILE"; '
        'then echo GATE=blocked; else echo GATE=allowed; fi'
    )
    result = subprocess.run(
        ["bash", "-c", cmd],
        env={
            **os.environ,
            "BOTFERENCE_HOME": str(repo_root),
            "MODE": mode,
            "REVIEW_FILE": str(review_file),
            "TEMPLATE_FILE": str(repo_root / "templates" / "HUMAN_REVIEW_NEEDED.md"),
        },
        capture_output=True,
        text=True,
        timeout=5,
    )
    assert result.returncode == 0, f"Shell failed: {result.stderr}"
    line = result.stdout.strip()
    return line.partition("=")[2]


class TestPlanningModeRouting:
    def test_parse_loop_args_splits_plan_and_research_plan(self):
        # bare plan → freeform: no prompt file, botference mode on
        plan = _shell_parse_loop_args("plan")
        assert plan["LOOP_MODE"] == "plan"
        assert plan["PROMPT_FILE"] == ""
        assert plan["BOTFERENCE_MODE"] == "true"
        assert plan["UI_MODE"] == "ink"

        # research-plan → structured: uses prompts/plan.md, botference mode on
        rp = _shell_parse_loop_args("research-plan")
        assert rp["LOOP_MODE"] == "research-plan"
        assert rp["PROMPT_FILE"] == "prompts/plan.md"
        assert rp["BOTFERENCE_MODE"] == "true"

    def test_parse_loop_args_supports_claude_interactive_transport(self):
        plan = _shell_parse_loop_args("plan", "--claude-interactive")
        assert plan["LOOP_MODE"] == "plan"
        assert plan["CLAUDE_TRANSPORT"] == "tmux"

        explicit = _shell_parse_loop_args("plan", "--claude-transport", "programmatic")
        assert explicit["CLAUDE_TRANSPORT"] == "programmatic"

    def test_no_mode_word_opens_the_room(self):
        bare = _shell_parse_loop_args()
        assert (bare["LOOP_MODE"], bare["PROMPT_FILE"], bare["BOTFERENCE_MODE"]) == (
            "plan", "", "true")

    def test_pipe_flag_alone_still_means_the_build_loop(self):
        piped = _shell_parse_loop_args("-p")
        assert (piped["LOOP_MODE"], piped["PROMPT_FILE"]) == ("build", "prompts/build.md")

    def test_a_bare_number_points_at_botference_build(self):
        script_dir = Path(__file__).resolve().parent.parent / "lib"
        result = subprocess.run(
            ["bash", "-c", f'source "{script_dir}/config.sh" && parse_loop_args 5'],
            capture_output=True, text=True, timeout=5,
        )
        assert result.returncode != 0
        assert "botference build 5" in result.stderr

    def test_parse_loop_args_supports_archive_mode(self):
        archive = _shell_parse_loop_args("archive")
        assert archive["LOOP_MODE"] == "archive"
        assert archive["PROMPT_FILE"] == ""
        assert archive["BOTFERENCE_MODE"] == "false"

    def test_parse_loop_args_supports_init_mode(self):
        init = _shell_parse_loop_args("init", "--profile=greenfield-app")
        assert init["LOOP_MODE"] == "init"
        assert init["PROMPT_FILE"] == ""
        assert init["BOTFERENCE_MODE"] == "false"
        assert init["INIT_PROFILE"] == "greenfield-app"

    def test_parse_loop_args_supports_project_dir_option(self):
        init = _shell_parse_loop_args("init", "--project-dir=spaceship")
        assert init["BOTFERENCE_PROJECT_DIR_NAME"] == "botference-spaceship"

        plan = _shell_parse_loop_args("--project-dir", "space_ship-2", "plan")
        assert plan["LOOP_MODE"] == "plan"
        assert plan["BOTFERENCE_PROJECT_DIR_NAME"] == "botference-space_ship-2"

        explicit = _shell_parse_loop_args("init", "--project-dir=botference-spaceship")
        assert explicit["BOTFERENCE_PROJECT_DIR_NAME"] == "botference-spaceship"

    def test_interactive_plan_mode_helper(self):
        assert _shell_eval_config("plan")["INTERACTIVE_PLAN"] == "true"
        assert _shell_eval_config("research-plan")["INTERACTIVE_PLAN"] == "true"
        assert _shell_eval_config("-p", "plan")["INTERACTIVE_PLAN"] == "false"
        assert _shell_eval_config("build")["INTERACTIVE_PLAN"] == "false"

    def test_human_review_gate_does_not_block_planning_modes(self, tmp_path):
        assert _shell_human_review_gate("plan", tmp_path) == "allowed"
        assert _shell_human_review_gate("research-plan", tmp_path) == "allowed"

    def test_human_review_gate_still_blocks_build_mode(self, tmp_path):
        assert _shell_human_review_gate("build", tmp_path) == "blocked"


class TestInitModeLauncher:
    def test_botference_init_creates_project_local_state(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent

        result = subprocess.run(
            [str(repo_root / "botference"), "init", "--profile=greenfield-app"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        project_dir = tmp_path / "botference"
        assert project_dir.is_dir()
        assert (project_dir / "README.md").is_file()
        assert (project_dir / "project.json").is_file()
        assert (project_dir / "implementation-plan.md").is_file()
        assert (project_dir / "checkpoint.md").is_file()
        assert (project_dir / "build" / "AI-generated-outputs").is_dir()
        assert (project_dir / "archive").is_dir()
        assert not (tmp_path / "run").exists()
        assert not (tmp_path / "implementation-plan.md").exists()

        project_json = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
        assert project_json["profile"] == "greenfield-app"
        assert project_json["modes"]["build"] is True
        assert project_json["write_roots"]["plan"] == ["botference"]
        assert project_json["write_roots"]["build"] == ["botference"]

    @pytest.mark.skipif(shutil.which("node") is None, reason="needs node")
    def test_botference_init_puts_the_project_in_discuss_scope(self, tmp_path):
        """init is the one gesture: it also writes .botference/site.json,
        gitignores .botference/ and registers the folder (botference site)."""
        repo_root = Path(__file__).resolve().parent.parent
        result = subprocess.run(
            [str(repo_root / "botference"), "init", "--serve", "8123"],
            cwd=tmp_path,
            env={**os.environ, "BOTFERENCE_HOME": str(repo_root)},
            capture_output=True, text=True, timeout=20,
        )
        assert result.returncode == 0, result.stderr
        marker = json.loads((tmp_path / ".botference" / "site.json").read_text(encoding="utf-8"))
        assert marker == {"kind": "plain", "serve_origin": "", "enabled": True}, \
            "a folder that is neither a book nor a blog is a plain project (no origin)"
        assert ".botference/" in (tmp_path / ".gitignore").read_text(encoding="utf-8").splitlines()
        registry = json.loads(Path(os.environ["BOTFERENCE_SITES_REGISTRY"]).read_text(encoding="utf-8"))
        assert str(tmp_path.resolve()) in registry["roots"]
        assert "in scope" in result.stdout

    def test_botference_init_supports_custom_project_dir(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent

        result = subprocess.run(
            [str(repo_root / "botference"), "init", "--project-dir=spaceship"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        project_dir = tmp_path / "botference-spaceship"
        assert project_dir.is_dir()
        assert not (tmp_path / "botference").exists()
        project_json = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
        assert project_json["write_roots"]["plan"] == ["botference-spaceship"]
        assert project_json["write_roots"]["build"] == ["botference-spaceship"]


class TestArchiveModeLauncher:
    def test_botference_archive_runs_archive_script(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        work = tmp_path / "work"
        work.mkdir()
        build = tmp_path / "build"
        build.mkdir()
        (work / "checkpoint.md").write_text(
            "**Thread:** demo-thread\n"
            "**Last updated:** 2026-03-29\n",
            encoding="utf-8",
        )
        (work / "implementation-plan.md").write_text(
            "- [ ] 1. Demo task **coder**\n",
            encoding="utf-8",
        )
        (work / "HUMAN_REVIEW_NEEDED.md").write_text(
            "# HUMAN REVIEW NEEDED\n",
            encoding="utf-8",
        )
        (work / "inbox.md").write_text("operator note\n", encoding="utf-8")
        (tmp_path / "CHANGELOG.md").write_text("# CHANGELOG\n\nentry\n", encoding="utf-8")
        (work / "iteration_count").write_text("7\n", encoding="utf-8")
        (build / "logs").mkdir()
        (build / "logs" / "usage.jsonl").write_text("", encoding="utf-8")

        result = subprocess.run(
            [str(repo_root / "botference"), "archive"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        archive_dir = tmp_path / "archive" / "2026-03-29_demo-thread"
        assert archive_dir.is_dir()
        assert (archive_dir / "checkpoint.md").is_file()
        assert (archive_dir / "implementation-plan.md").is_file()
        assert (archive_dir / "CHANGELOG.md").is_file()
        assert (work / "checkpoint.md").is_file()
        assert (work / "implementation-plan.md").is_file()
        assert (work / "HUMAN_REVIEW_NEEDED.md").is_file()
        assert (work / "iteration_count").read_text(encoding="utf-8").strip() == "0"

    def test_botference_archive_uses_suffix_when_archive_dir_exists(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        work = tmp_path / "work"
        work.mkdir()
        build = tmp_path / "build"
        build.mkdir()
        (work / "checkpoint.md").write_text(
            "**Thread:** demo-thread\n"
            "**Last updated:** 2026-03-29\n",
            encoding="utf-8",
        )
        (work / "implementation-plan.md").write_text(
            "- [ ] 1. Demo task **coder**\n",
            encoding="utf-8",
        )
        (work / "HUMAN_REVIEW_NEEDED.md").write_text(
            "# HUMAN REVIEW NEEDED\n",
            encoding="utf-8",
        )
        (work / "inbox.md").write_text("", encoding="utf-8")
        (tmp_path / "CHANGELOG.md").write_text("# CHANGELOG\n", encoding="utf-8")
        (work / "iteration_count").write_text("1\n", encoding="utf-8")
        (build / "logs").mkdir()
        (build / "logs" / "usage.jsonl").write_text("", encoding="utf-8")
        (tmp_path / "archive" / "2026-03-29_demo-thread").mkdir(parents=True)

        result = subprocess.run(
            [str(repo_root / "botference"), "archive"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        assert "Archive target exists" in result.stdout
        assert (tmp_path / "archive" / "2026-03-29_demo-thread_2").is_dir()

    def _setup_archive_project(self, tmp_path):
        """Helper: minimal project layout for archive tests."""
        repo_root = Path(__file__).resolve().parent.parent
        work = tmp_path / "work"
        work.mkdir()
        build = tmp_path / "build"
        build.mkdir()
        (work / "checkpoint.md").write_text(
            "**Thread:** demo-thread\n"
            "**Last updated:** 2026-03-29\n",
            encoding="utf-8",
        )
        (work / "implementation-plan.md").write_text(
            "- [ ] 1. Demo task **coder**\n",
            encoding="utf-8",
        )
        (work / "HUMAN_REVIEW_NEEDED.md").write_text(
            "# HUMAN REVIEW NEEDED\n",
            encoding="utf-8",
        )
        (work / "inbox.md").write_text("", encoding="utf-8")
        (tmp_path / "CHANGELOG.md").write_text("# CHANGELOG\n", encoding="utf-8")
        (work / "iteration_count").write_text("1\n", encoding="utf-8")
        (build / "logs").mkdir()
        (build / "logs" / "usage.jsonl").write_text("", encoding="utf-8")
        return repo_root, work

    def _run_archive(self, tmp_path, repo_root):
        return subprocess.run(
            [str(repo_root / "botference"), "archive"],
            cwd=tmp_path,
            env={**os.environ, "BOTFERENCE_HOME": str(repo_root)},
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_archive_moves_handoff_history(self, tmp_path):
        repo_root, work = self._setup_archive_project(tmp_path)
        # Create handoff history directory with files
        hist = work / "handoffs" / "claude"
        hist.mkdir(parents=True)
        (hist / "2026-03-29T12-00-00Z_handoff.md").write_text(
            "---\nmodel: claude\n---\n## Objective\ntest\n", encoding="utf-8"
        )
        hist_codex = work / "handoffs" / "codex"
        hist_codex.mkdir(parents=True)
        (hist_codex / "2026-03-29T13-00-00Z_handoff.md").write_text(
            "---\nmodel: codex\n---\n## Objective\ntest\n", encoding="utf-8"
        )

        result = self._run_archive(tmp_path, repo_root)
        assert result.returncode == 0, result.stderr

        archive_dir = tmp_path / "archive" / "2026-03-29_demo-thread"
        # History moved into archive
        assert (archive_dir / "handoffs" / "claude" / "2026-03-29T12-00-00Z_handoff.md").is_file()
        assert (archive_dir / "handoffs" / "codex" / "2026-03-29T13-00-00Z_handoff.md").is_file()
        # Original history dir removed
        assert not (work / "handoffs").exists()
        assert "Archived handoff history" in result.stdout

    def test_archive_clears_live_handoff_files(self, tmp_path):
        repo_root, work = self._setup_archive_project(tmp_path)
        (work / "handoff-claude.md").write_text("live claude handoff", encoding="utf-8")
        (work / "handoff-codex.md").write_text("live codex handoff", encoding="utf-8")

        result = self._run_archive(tmp_path, repo_root)
        assert result.returncode == 0, result.stderr

        assert not (work / "handoff-claude.md").exists()
        assert not (work / "handoff-codex.md").exists()

    def test_archive_succeeds_without_handoff_files(self, tmp_path):
        """Archive works cleanly when no relay has ever occurred."""
        repo_root, work = self._setup_archive_project(tmp_path)
        # No handoff files or directories created

        result = self._run_archive(tmp_path, repo_root)
        assert result.returncode == 0, result.stderr

        archive_dir = tmp_path / "archive" / "2026-03-29_demo-thread"
        assert archive_dir.is_dir()
        assert not (archive_dir / "handoffs").exists()
        assert "Archived handoff history" not in result.stdout

    def test_archive_supports_project_local_botference_dir(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        build = project_dir / "build"
        project_dir.mkdir()
        build.mkdir()
        (project_dir / "checkpoint.md").write_text(
            "**Thread:** demo-thread\n"
            "**Last updated:** 2026-03-29\n",
            encoding="utf-8",
        )
        (project_dir / "implementation-plan.md").write_text(
            "- [ ] 1. Demo task **coder**\n",
            encoding="utf-8",
        )
        (project_dir / "HUMAN_REVIEW_NEEDED.md").write_text(
            "# HUMAN REVIEW NEEDED\n",
            encoding="utf-8",
        )
        (project_dir / "inbox.md").write_text("operator note\n", encoding="utf-8")
        (project_dir / "CHANGELOG.md").write_text("# CHANGELOG\n\nentry\n", encoding="utf-8")
        (project_dir / "iteration_count").write_text("7\n", encoding="utf-8")
        (build / "logs").mkdir()
        (build / "logs" / "usage.jsonl").write_text("", encoding="utf-8")

        result = subprocess.run(
            [str(repo_root / "botference"), "archive"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        archive_dir = tmp_path / "botference" / "archive" / "2026-03-29_demo-thread"
        assert archive_dir.is_dir()
        assert (archive_dir / "checkpoint.md").is_file()
        assert (archive_dir / "implementation-plan.md").is_file()
        assert (archive_dir / "CHANGELOG.md").is_file()
        assert (project_dir / "checkpoint.md").is_file()
        assert (project_dir / "implementation-plan.md").is_file()
        assert (project_dir / "iteration_count").read_text(encoding="utf-8").strip() == "0"


class TestProjectLocalPolicy:
    def test_framework_agents_are_not_treated_as_project_overrides_in_self_hosted_layout(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        built_in_agents = tmp_path / ".claude" / "agents"
        built_in_agents.mkdir(parents=True)
        (built_in_agents / "coder.md").write_text("# coder\n", encoding="utf-8")

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
export BOTFERENCE_HOME="{tmp_path}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
validate_project_agents
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        assert result.stderr == ""

    def test_build_mode_can_be_disabled_per_project(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        project_dir.mkdir()
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": False},
                    "write_roots": {"plan": ["botference"], "build": ["botference"]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )

        result = subprocess.run(
            [str(repo_root / "botference"), "build"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 1
        assert "disabled by" in result.stderr
        assert "project.json" in result.stderr

    def test_reserved_project_agent_requires_explicit_override(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        agents_dir = project_dir / "agents"
        agents_dir.mkdir(parents=True)
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {"plan": ["botference"], "build": ["botference"]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )
        (agents_dir / "coder.md").write_text("# coder\n", encoding="utf-8")

        result = subprocess.run(
            [str(repo_root / "botference"), "archive"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 1
        assert "shadows a built-in agent" in result.stderr
        assert "agent_overrides" in result.stderr

    def test_init_project_uses_custom_project_dir_name(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        custom_dir = "space_ship-2"
        expected_dir = "botference-space_ship-2"

        result = subprocess.run(
            [sys.executable, str(repo_root / "scripts" / "init_project.py"), "--profile", "vault-drafter"],
            cwd=tmp_path,
            env={
                **os.environ,
                "BOTFERENCE_HOME": str(repo_root),
                "BOTFERENCE_PROJECT_ROOT": str(tmp_path),
                "BOTFERENCE_PROJECT_DIR_NAME": custom_dir,
            },
            capture_output=True,
            text=True,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        project_dir = tmp_path / expected_dir
        assert project_dir.is_dir()
        policy = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
        assert policy["write_roots"]["plan"] == [expected_dir]
        assert policy["write_roots"]["build"] == [expected_dir]

    def test_non_git_snapshot_scopes_to_owned_paths(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        build_dir = project_dir / "build"
        wiki_dir = project_dir / "wiki"
        project_dir.mkdir()
        build_dir.mkdir()
        wiki_dir.mkdir()
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {
                        "plan": ["botference"],
                        "build": ["botference/build", "botference/wiki"],
                    },
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )
        (project_dir / "checkpoint.md").write_text("checkpoint\n", encoding="utf-8")
        (build_dir / "draft.md").write_text("draft\n", encoding="utf-8")
        (wiki_dir / "entry.md").write_text("entry\n", encoding="utf-8")
        generated_dir = project_dir / "projects" / "demo" / ".next" / "server" / "chunks"
        vendor_dir = project_dir / "projects" / "demo" / "node_modules" / "pkg"
        netlify_dir = project_dir / "projects" / "demo" / ".netlify" / "functions"
        generated_dir.mkdir(parents=True)
        vendor_dir.mkdir(parents=True)
        netlify_dir.mkdir(parents=True)
        (generated_dir / "bundle.js").write_text("generated\n", encoding="utf-8")
        (vendor_dir / "index.js").write_text("vendor\n", encoding="utf-8")
        (netlify_dir / "handler.js").write_text("netlify\n", encoding="utf-8")
        (tmp_path / "large-note.md").write_text("outside scope\n", encoding="utf-8")

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
source "{repo_root / "lib" / "post-run.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
snapshot=$(mktemp)
plan_write_state_snapshot "$snapshot" build
cut -f2 "$snapshot"
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        paths = set(filter(None, result.stdout.splitlines()))
        assert "botference/checkpoint.md" in paths
        assert "botference/build/draft.md" in paths
        assert "botference/wiki/entry.md" in paths
        assert "large-note.md" in paths
        assert "botference/projects/demo/.next/server/chunks/bundle.js" not in paths
        assert "botference/projects/demo/node_modules/pkg/index.js" not in paths
        assert "botference/projects/demo/.netlify/functions/handler.js" not in paths

    @staticmethod
    def _git_snapshot_audit(tmp_path, change, extra_env=""):
        """Snapshot a temp git repo, run `change`, audit, return changed paths."""
        repo_root = Path(__file__).resolve().parent.parent
        subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
        (tmp_path / "tracked.md").write_text("one\n", encoding="utf-8")
        subprocess.run(["git", "add", "tracked.md"], cwd=tmp_path, check=True)
        subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
            cwd=tmp_path,
            check=True,
        )
        (tmp_path / "edited.png").write_bytes(b"\x89PNG" + b"\0" * 64)
        (tmp_path / "untouched.png").write_bytes(b"\x89PNG" + b"\1" * 64)
        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
source "{repo_root / "lib" / "post-run.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
{extra_env}
init_botference_paths
before=$(mktemp); after=$(mktemp)
plan_write_state_snapshot "$before" plan
{change}
plan_write_state_snapshot "$after" plan
plan_collect_changed_paths "$before" "$after"
'''
        result = subprocess.run(
            ["bash", "-c", cmd], capture_output=True, text=True, cwd=tmp_path, timeout=20
        )
        assert result.returncode == 0, result.stderr
        return set(filter(None, result.stdout.splitlines()))

    def test_git_snapshot_reports_edited_files_only(self, tmp_path):
        changed = self._git_snapshot_audit(
            tmp_path,
            "printf 'more bytes' >> edited.png; printf 'two\\n' > tracked.md; "
            "printf new > added.md",
        )
        assert changed == {"edited.png", "tracked.md", "added.md"}

    def test_git_snapshot_skips_stat_above_untracked_limit(self, tmp_path):
        changed = self._git_snapshot_audit(
            tmp_path,
            "printf 'more bytes' >> edited.png; printf new > added.md",
            extra_env="export BOTFERENCE_SNAPSHOT_STAT_LIMIT=1",
        )
        # Above the limit untracked files are listed by path only: a new file
        # still shows up, an edit to an existing untracked file does not.
        assert changed == {"added.md"}

    def test_project_local_plan_policy_allows_any_work_file(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        exports_dir = project_dir / "exports"
        project_dir.mkdir()
        exports_dir.mkdir()
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {"plan": ["botference"], "build": ["botference"]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )
        work_file = exports_dir / "caucus.md"
        outside_file = tmp_path / "notes.md"
        work_file.write_text("export\n", encoding="utf-8")
        outside_file.write_text("outside\n", encoding="utf-8")

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
policy_path_allowed "{work_file}" plan && echo work-ok
policy_path_allowed "{outside_file}" plan && echo outside-ok
true
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        lines = set(filter(None, result.stdout.splitlines()))
        assert "work-ok" in lines
        assert "outside-ok" not in lines

    def test_root_project_policy_dot_allows_workspace_writes(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        projects_file = tmp_path / "projects" / "paper" / "README.md"
        git_file = tmp_path / ".git" / "config"
        projects_file.parent.mkdir(parents=True)
        git_file.parent.mkdir()
        projects_file.write_text("paper\n", encoding="utf-8")
        git_file.write_text("git\n", encoding="utf-8")
        (tmp_path / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "portfolio-workspace",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {"plan": ["."], "build": ["."]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
echo "config=$BOTFERENCE_PROJECT_CONFIG_FILE"
policy_path_allowed "{projects_file}" plan && echo projects-ok
policy_path_allowed "{git_file}" plan && echo git-ok
true
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        lines = set(filter(None, result.stdout.splitlines()))
        assert f"config={tmp_path / 'project.json'}" in lines
        assert "projects-ok" in lines
        assert "git-ok" not in lines

    def test_project_local_plan_policy_requires_explicit_roots(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        exports_dir = project_dir / "exports"
        project_dir.mkdir()
        exports_dir.mkdir()
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {"plan": [], "build": ["botference"]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )
        work_file = exports_dir / "caucus.md"

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
policy_path_allowed "{work_file}" plan && echo work-ok
true
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        lines = set(filter(None, result.stdout.splitlines()))
        assert "work-ok" not in lines

    def test_project_plan_artifacts_are_allowed_without_wide_project_writes(self, tmp_path):
        repo_root = Path(__file__).resolve().parent.parent
        project_dir = tmp_path / "botference"
        project_dir.mkdir()
        (project_dir / "project.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "profile": "vault-drafter",
                    "modes": {"plan": True, "research_plan": True, "build": True},
                    "write_roots": {"plan": ["botference"], "build": ["botference"]},
                    "agent_overrides": [],
                }
            ),
            encoding="utf-8",
        )
        plan_file = tmp_path / "projects" / "alpha-project" / "implementation-plan.md"
        checkpoint_file = tmp_path / "projects" / "alpha-project" / "checkpoint.md"
        review_file = (
            tmp_path
            / "projects"
            / "alpha-project"
            / "reviewer-comments"
            / "AI-reviewer_comments_round-1.md"
        )
        content_file = tmp_path / "projects" / "alpha-project" / "README.md"
        review_file.parent.mkdir(parents=True)
        plan_file.write_text("plan\n", encoding="utf-8")
        checkpoint_file.write_text("checkpoint\n", encoding="utf-8")
        review_file.write_text("review\n", encoding="utf-8")
        content_file.write_text("project content\n", encoding="utf-8")

        cmd = f'''
source "{repo_root / "lib" / "config.sh"}"
export BOTFERENCE_HOME="{repo_root}"
export BOTFERENCE_PROJECT_ROOT="{tmp_path}"
init_botference_paths
policy_path_allowed "{plan_file}" plan && echo plan-ok
policy_path_allowed "{checkpoint_file}" plan && echo checkpoint-ok
policy_path_allowed "{review_file}" plan && echo review-ok
policy_path_allowed "{content_file}" plan && echo content-ok
policy_path_allowed "{plan_file}" build && echo build-plan-ok
true
'''
        result = subprocess.run(
            ["bash", "-c", cmd],
            capture_output=True,
            text=True,
            cwd=tmp_path,
            timeout=10,
        )

        assert result.returncode == 0, result.stderr
        lines = set(filter(None, result.stdout.splitlines()))
        assert "plan-ok" in lines
        assert "checkpoint-ok" in lines
        assert "review-ok" in lines
        assert "content-ok" not in lines
        assert "build-plan-ok" not in lines


class TestPlanningPromptPolicy:
    def test_plan_dispatcher_is_lazy_and_shell_limited(self):
        text = (Path(__file__).resolve().parent.parent / "prompts" / "plan.md").read_text(encoding="utf-8")
        assert "inspect only the files and paths needed" in text
        assert "scan the whole workspace up front" not in text
        assert "Scan the workspace first" not in text
        assert "`git diff`" in text

    def test_plan_agent_prompt_is_lazy_and_shell_limited(self):
        text = (Path(__file__).resolve().parent.parent / ".claude" / "agents" / "plan.md").read_text(encoding="utf-8")
        assert "inspect only the files and paths needed" in text
        assert "Read / Glob / Grep / Bash / WebSearch / WebFetch" in text
        assert "`git diff`" in text


# ── Relay command parsing ─────────────────────────────────


class TestRelayParsing:
    """parse_input for all relay command forms."""

    # ── canonical: /relay @model ──

    def test_relay_at_claude(self):
        p = parse_input("/relay @claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_relay_at_codex(self):
        p = parse_input("/relay @codex")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    # ── canonical without @: /relay model ──

    def test_relay_claude_no_at(self):
        p = parse_input("/relay claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_relay_codex_no_at(self):
        p = parse_input("/relay codex")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    # ── hyphenated aliases: /relay-claude, /relay-codex ──

    def test_relay_hyphen_claude(self):
        p = parse_input("/relay-claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_relay_hyphen_codex(self):
        p = parse_input("/relay-codex")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    # ── /tag alias ──

    def test_tag_at_claude(self):
        p = parse_input("/tag @claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_tag_at_codex(self):
        p = parse_input("/tag @codex")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    def test_tag_claude_no_at(self):
        p = parse_input("/tag claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_tag_codex_no_at(self):
        p = parse_input("/tag codex")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    # ── case insensitivity ──

    def test_relay_case_insensitive(self):
        p = parse_input("/Relay @Claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    def test_tag_case_insensitive(self):
        p = parse_input("/TAG @CODEX")
        assert p.kind is InputKind.RELAY
        assert p.target == "codex"

    def test_relay_hyphen_case_insensitive(self):
        p = parse_input("/Relay-Claude")
        assert p.kind is InputKind.RELAY
        assert p.target == "claude"

    # ── all aliases produce identical ParsedInput ──

    def test_all_claude_aliases_equivalent(self):
        forms = [
            "/relay @claude",
            "/relay claude",
            "/relay-claude",
            "/tag @claude",
            "/tag claude",
        ]
        results = [parse_input(f) for f in forms]
        for r in results:
            assert r.kind is InputKind.RELAY
            assert r.target == "claude"

    def test_all_codex_aliases_equivalent(self):
        forms = [
            "/relay @codex",
            "/relay codex",
            "/relay-codex",
            "/tag @codex",
            "/tag codex",
        ]
        results = [parse_input(f) for f in forms]
        for r in results:
            assert r.kind is InputKind.RELAY
            assert r.target == "codex"

    # ── invalid relay forms ──

    def test_relay_no_target(self):
        p = parse_input("/relay")
        assert p.kind is InputKind.RELAY
        assert p.target == ""

    def test_tag_no_target(self):
        p = parse_input("/tag")
        assert p.kind is InputKind.RELAY
        assert p.target == ""

    # ── @both (and its @all alias) ──

    def test_all_both_aliases_equivalent(self):
        forms = [
            "/relay @both",
            "/relay both",
            "/relay-both",
            "/relay @all",   # @all normalizes to both
            "/relay all",
            "/tag @both",
        ]
        results = [parse_input(f) for f in forms]
        for r in results:
            assert r.kind is InputKind.RELAY
            assert r.target == "both"

    def test_relay_unknown_model(self):
        p = parse_input("/relay @gemini")
        assert p.kind is InputKind.RELAY
        assert p.target == ""

    def test_tag_unknown_model(self):
        p = parse_input("/tag random")
        assert p.kind is InputKind.RELAY
        assert p.target == ""

    def test_relay_with_trailing_text(self):
        """Extra args after the model are rejected."""
        p = parse_input("/relay @claude extra stuff")
        assert p.kind is InputKind.RELAY
        assert p.target == ""


# ── Relay dispatch ────────────────────────────────────────


@pytest.mark.asyncio
class TestBotferenceRelay:
    async def test_relay_invalid_target_shows_usage(self):
        c, _, _, ui = _make_botference()
        await c.handle_input("/relay", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("usage" in t.lower() for t in system_msgs)

    async def test_relay_at_all_routes_to_both(self):
        """/relay @all is an alias for @both; with no sessions it explains that."""
        c, _, _, ui = _make_botference()
        await c.handle_input("/relay @all", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("no active session" in t.lower() for t in system_msgs)

    async def test_relay_no_session_shows_error(self):
        """Relay target with no active session should explain the issue."""
        c, _, _, ui = _make_botference()
        await c.handle_input("/relay @claude", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("no active session" in t.lower() for t in system_msgs)

    async def test_relay_with_active_session_dispatches(self):
        """Relay target with an active session reaches _relay_model."""
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("init")],
        )
        # Initialize claude first
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()
        # Now relay
        await c.handle_input("/relay @claude", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        # Should NOT see "no active session" — should reach the stub
        assert not any("no active session" in t.lower() for t in system_msgs)

    async def test_relay_aliases_all_reach_same_dispatch(self):
        """All valid relay forms for a model hit the same code path."""
        forms = [
            "/relay @claude",
            "/relay claude",
            "/relay-claude",
            "/tag @claude",
            "/tag claude",
        ]
        for form in forms:
            c, _, _, ui = _make_botference(claude_responses=[_ok("init")])
            await c.handle_input("@claude setup", ui)
            ui.room_entries.clear()
            await c.handle_input(form, ui)
            system_msgs = [t for s, t in ui.room_entries if s == "system"]
            # All should reach the relay stub, not show usage error
            assert not any("usage" in t.lower() for t in system_msgs), (
                f"Form {form!r} showed usage error instead of dispatching"
            )

    async def test_relay_does_not_affect_router(self):
        """Relay command should not change the auto-router's current route."""
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("init")],
        )
        await c.handle_input("@claude hello", ui)
        assert c.router.current_route == "@claude"
        await c.handle_input("/relay @claude", ui)
        assert c.router.current_route == "@claude"


# ── Relay controller state (task 3) ──────────────────────


class TestRelayTierConstants:
    def test_constants_exist_and_ordered(self):
        from botference import RELAY_TIER_SELF_MAX, RELAY_TIER_CROSS_MAX
        assert RELAY_TIER_SELF_MAX < RELAY_TIER_CROSS_MAX
        assert RELAY_TIER_SELF_MAX == 70
        assert RELAY_TIER_CROSS_MAX == 90


class TestYieldPressureStorage:
    def test_update_pct_stores_yield_pressure(self):
        """_update_pct stores normalized yield pressure from adapter.context_percent."""
        c, claude, codex, ui = _make_botference()
        resp = AdapterResponse(
            text="test", input_tokens=50000, context_window=200000,
        )
        claude.context_percent = lambda r: 42.5
        claude.context_tokens = lambda r: 50000
        c._update_pct("claude", resp)
        assert c.yield_pressure("claude") == pytest.approx(42.5)

    def test_yield_pressure_defaults_to_zero(self):
        """yield_pressure returns 0.0 for models with no recorded pressure."""
        c, _, _, _ = _make_botference()
        assert c.yield_pressure("claude") == 0.0
        assert c.yield_pressure("codex") == 0.0

    def test_yield_pressure_independent_per_model(self):
        """Each model tracks its own yield pressure independently."""
        c, claude, codex, ui = _make_botference()
        resp_c = AdapterResponse(text="c", input_tokens=80000, context_window=1000000)
        resp_x = AdapterResponse(text="x", input_tokens=50000, context_window=200000)
        claude.context_percent = lambda r: 35.0
        claude.context_tokens = lambda r: 80000
        codex.context_percent = lambda r: 78.0
        codex.context_tokens = lambda r: 50000
        c._update_pct("claude", resp_c)
        c._update_pct("codex", resp_x)
        assert c.yield_pressure("claude") == pytest.approx(35.0)
        assert c.yield_pressure("codex") == pytest.approx(78.0)

    def test_yield_pressure_updates_on_each_turn(self):
        """yield_pressure reflects the most recent _update_pct call."""
        c, claude, _, _ = _make_botference()
        resp1 = AdapterResponse(text="t1", input_tokens=10000, context_window=200000)
        claude.context_percent = lambda r: 20.0
        claude.context_tokens = lambda r: 10000
        c._update_pct("claude", resp1)
        assert c.yield_pressure("claude") == pytest.approx(20.0)

        resp2 = AdapterResponse(text="t2", input_tokens=90000, context_window=200000)
        claude.context_percent = lambda r: 85.0
        claude.context_tokens = lambda r: 90000
        c._update_pct("claude", resp2)
        assert c.yield_pressure("claude") == pytest.approx(85.0)

    def test_yield_pressure_stored_alongside_raw_occupancy(self):
        """Both raw occupancy and normalized yield pressure are stored together."""
        c, claude, _, _ = _make_botference()
        resp = AdapterResponse(text="t", input_tokens=100000, context_window=1000000)
        claude.context_percent = lambda r: 50.0
        claude.context_tokens = lambda r: 100000
        c._update_pct("claude", resp)
        # Raw occupancy: 100000/1000000 = 10%
        assert c._claude_pct == pytest.approx(10.0)
        # Normalized yield pressure: 50%
        assert c.yield_pressure("claude") == pytest.approx(50.0)


class TestRelayBoundary:
    def test_relay_boundary_none_by_default(self):
        """relay_boundary returns None for models with no relay."""
        c, _, _, _ = _make_botference()
        assert c.relay_boundary("claude") is None
        assert c.relay_boundary("codex") is None

    def test_set_relay_boundary_records_last_turn_index(self):
        """set_relay_boundary records the turn_index of the last transcript entry."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "hello")
        c.transcript.add("claude", "hi back")
        c.set_relay_boundary("claude")
        assert c.relay_boundary("claude") == 1  # second entry, 0-indexed

    def test_relay_boundary_empty_transcript(self):
        """set_relay_boundary on empty transcript records -1."""
        c, _, _, _ = _make_botference()
        c.set_relay_boundary("claude")
        assert c.relay_boundary("claude") == -1

    def test_relay_boundary_independent_per_model(self):
        """Each model's relay boundary is tracked independently."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "msg 1")
        c.set_relay_boundary("claude")
        c.transcript.add("user", "msg 2")
        c.transcript.add("codex", "reply")
        c.set_relay_boundary("codex")
        assert c.relay_boundary("claude") == 0
        assert c.relay_boundary("codex") == 2

    def test_relay_boundary_updates_on_second_relay(self):
        """A second relay for the same model updates the boundary."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "msg 1")
        c.set_relay_boundary("claude")
        assert c.relay_boundary("claude") == 0
        c.transcript.add("user", "msg 2")
        c.transcript.add("claude", "reply")
        c.set_relay_boundary("claude")
        assert c.relay_boundary("claude") == 2


# ── Relay generation (task 5) ────────────────────────────

from paths import BotferencePaths
from botference import RELAY_TIER_SELF_MAX, RELAY_TIER_CROSS_MAX

_VALID_HANDOFF_BODY = """\
## Objective
Test relay objective

## Resolved Decisions
None

## Open Questions
None

## Positions In Play

### Converging
None

### Contested
None

## Constraints
None

## Current Thread
Testing relay

## Response Obligation
Continue testing

## Decision Criteria
None

## Next Action
Proceed with next step
"""


def _make_relay_botference(
    tmp_path,
    claude_responses=None,
    codex_responses=None,
):
    """Create a Botference with paths pointing to tmp_path for file-write tests."""
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    archive_dir = tmp_path / "archive"
    archive_dir.mkdir()
    # botference_home must point to the repo root so prompts/relay.md is found
    repo_root = Path(__file__).resolve().parent.parent
    paths = BotferencePaths(
        botference_home=repo_root,
        project_root=tmp_path,
        project_dir=tmp_path,
        work_dir=work_dir,
        build_dir=tmp_path,
        archive_dir=archive_dir,
    )
    claude = MockAdapter(claude_responses or [_ok("init")])
    codex = MockAdapter(codex_responses or [_ok("init")])
    ui = MockUI()
    c = Botference(
        claude=claude, codex=codex,
        system_prompt="Test prompt", task="Test task",
        paths=paths,
    )
    return c, claude, codex, ui, work_dir


@pytest.mark.asyncio
class TestRelayGeneration:
    """Task 5: relay generation with tier selection, file writes, teardown."""

    async def test_self_authored_relay_success(self, tmp_path):
        """Self-authored relay immediately restarts and keeps only history."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        # Initialize claude
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()

        # Relay claude
        await c.handle_input("/relay @claude", ui)

        # Room confirmation
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: self" in t.lower() for t in system_msgs)
        assert any("started a fresh session" in t.lower() for t in system_msgs)

        # No success-path live file remains
        live_file = work_dir / "handoff-claude.md"
        assert not live_file.exists()

        # History file written
        history_dir = work_dir / "handoffs" / "claude"
        assert history_dir.exists()
        history_files = list(history_dir.iterdir())
        assert len(history_files) == 1
        assert history_files[0].name.endswith("_handoff.md")
        content = history_files[0].read_text()
        assert "model: claude" in content
        assert "generation_tier: self" in content
        assert "## Objective" in content

        # Relay restarts immediately
        assert len(claude.send_calls) == 2
        assert "claude" in c._models_initialized

    async def test_self_authored_relay_codex(self, tmp_path):
        """Self-authored relay works for codex too."""
        c, _, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@codex hello", ui)
        ui.room_entries.clear()

        await c.handle_input("/relay @codex", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed codex" in t.lower() for t in system_msgs)
        assert not (work_dir / "handoff-codex.md").exists()
        assert (work_dir / "handoffs" / "codex").exists()
        assert len(codex.send_calls) == 2
        assert "codex" in c._models_initialized

    async def test_cross_authored_relay(self, tmp_path):
        """Cross-authored tier used when yield pressure is moderate."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY)],
            codex_responses=[_ok("init")],
        )
        # Initialize both models
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)

        # Set claude's yield pressure to cross tier (>= 70, < 90)
        c._yield_pressure["codex"] = 75.0
        ui.room_entries.clear()

        # Relay codex — claude (peer) generates the handoff
        await c.handle_input("/relay @codex", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed codex" in t.lower() for t in system_msgs)
        assert any("tier: cross" in t.lower() for t in system_msgs)

    async def test_cross_skipped_when_peer_not_initialized(self, tmp_path):
        """Cross tier is skipped when peer has no session; falls to mechanical."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            codex_responses=[_ok("init")],
        )
        # Only init codex, not claude
        await c.handle_input("@codex hello", ui)
        # Set codex pressure to cross range
        c._yield_pressure["codex"] = 75.0
        ui.room_entries.clear()

        # Relay codex — cross should be skipped (claude not init'd),
        # falls through to mechanical which succeeds
        await c.handle_input("/relay @codex", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed codex" in t.lower() for t in system_msgs)
        assert any("tier: mechanical" in t.lower() for t in system_msgs)

    async def test_fallthrough_self_to_cross(self, tmp_path):
        """When self-authored fails validation, falls through to cross."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            # claude: init + bad self body; then good cross body for codex
            claude_responses=[_ok("init"), _ok("bad body no headings")],
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY)],
        )
        # Initialize both
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)
        ui.room_entries.clear()

        # Relay claude — self fails validation, falls to cross (codex generates)
        await c.handle_input("/relay @claude", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: cross" in t.lower() for t in system_msgs)

    async def test_self_fails_falls_to_mechanical(self, tmp_path):
        """Self-authored fails; mechanical fallback succeeds."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok("bad body"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()

        await c.handle_input("/relay @claude", ui)

        # Mechanical fallback succeeds
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: mechanical" in t.lower() for t in system_msgs)

        # Only history remains on success
        assert not (work_dir / "handoff-claude.md").exists()
        assert (work_dir / "handoffs" / "claude").exists()

    async def test_relay_immediately_reinitializes_claude(self, tmp_path):
        """Relay tears down the old session and immediately starts a new one."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        assert len(claude.send_calls) == 2
        assert "claude" in c._models_initialized

    async def test_relay_immediately_reinitializes_codex(self, tmp_path):
        """Relay tears down the old Codex session and immediately starts a new one."""
        c, _, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@codex hello", ui)
        await c.handle_input("/relay @codex", ui)

        assert len(codex.send_calls) == 2
        assert "codex" in c._models_initialized

    async def test_relay_boundary_recorded(self, tmp_path):
        """Relay records the transcript boundary index."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY)],
        )
        await c.handle_input("@claude hello", ui)
        assert c.relay_boundary("claude") is None

        await c.handle_input("/relay @claude", ui)
        assert c.relay_boundary("claude") is not None
        assert c.relay_boundary("claude") >= 0

    async def test_relay_warned_overlimit_cleared(self, tmp_path):
        """Teardown clears over-limit warning state."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY)],
        )
        await c.handle_input("@claude hello", ui)
        c._warned_overlimit_models.add("claude")
        await c.handle_input("/relay @claude", ui)

        assert "claude" not in c._warned_overlimit_models

    async def test_tier_sequence_low_pressure(self):
        """Low pressure → self, cross, mechanical."""
        c, _, _, _ = _make_botference()
        seq = c._relay_tier_sequence("claude", 30.0)
        assert seq == ["self", "cross", "mechanical"]

    async def test_tier_sequence_moderate_pressure(self):
        """Moderate pressure → cross, mechanical."""
        c, _, _, _ = _make_botference()
        seq = c._relay_tier_sequence("claude", 75.0)
        assert seq == ["cross", "mechanical"]

    async def test_tier_sequence_high_pressure(self):
        """High pressure → mechanical only."""
        c, _, _, _ = _make_botference()
        seq = c._relay_tier_sequence("claude", 95.0)
        assert seq == ["mechanical"]

    async def test_tier_sequence_boundary_self(self):
        """Exactly at RELAY_TIER_SELF_MAX → cross, mechanical."""
        c, _, _, _ = _make_botference()
        seq = c._relay_tier_sequence("claude", float(RELAY_TIER_SELF_MAX))
        assert seq == ["cross", "mechanical"]

    async def test_tier_sequence_boundary_cross(self):
        """Exactly at RELAY_TIER_CROSS_MAX → mechanical only."""
        c, _, _, _ = _make_botference()
        seq = c._relay_tier_sequence("claude", float(RELAY_TIER_CROSS_MAX))
        assert seq == ["mechanical"]

    async def test_handoff_doc_frontmatter_fields(self, tmp_path):
        """Generated handoff document has correct frontmatter fields."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        content = next((work_dir / "handoffs" / "claude").iterdir()).read_text()
        assert "model: claude" in content
        assert "session_id: mock-session" in content
        assert "room_mode: public" in content
        assert "lead: auto" in content
        assert "generation_tier: self" in content

    async def test_relay_strips_model_frontmatter(self, tmp_path):
        """If model includes frontmatter in response, it's stripped."""
        body_with_fm = (
            "---\nmodel: claude\nsession_id: bad\n---\n\n"
            + _VALID_HANDOFF_BODY
        )
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(body_with_fm), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        content = next((work_dir / "handoffs" / "claude").iterdir()).read_text()
        # Should have controller's frontmatter, not model's
        assert "session_id: mock-session" in content
        assert "session_id: bad" not in content

    async def test_relay_self_error_falls_through(self, tmp_path):
        """If self-authored resume raises, falls through to next tier."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init")],
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY)],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)

        # Make claude.resume raise on the relay call
        original_next = claude._next
        call_count = [0]
        async def failing_resume(msg):
            call_count[0] += 1
            raise RuntimeError("connection lost")
        claude.resume = failing_resume
        ui.room_entries.clear()

        # Relay claude — self raises, falls to cross (codex)
        await c.handle_input("/relay @claude", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: cross" in t.lower() for t in system_msgs)

    async def test_successful_relay_keeps_history_only(self, tmp_path):
        """Successful relay keeps the archived handoff but not a live file."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        assert not (work_dir / "handoff-claude.md").exists()
        history_dir = work_dir / "handoffs" / "claude"
        history_file = list(history_dir.iterdir())[0]
        assert "generation_tier: self" in history_file.read_text()

    async def test_sequential_relay_both_models(self, tmp_path):
        """Relay claude then codex — both restart immediately and keep history only."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        # Initialize both models
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)

        # Relay claude first (self tier, low pressure)
        ui.room_entries.clear()
        await c.handle_input("/relay @claude", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert "claude" in c._models_initialized

        # Now relay codex — both models should still end up initialized
        ui.room_entries.clear()
        await c.handle_input("/relay @codex", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed codex" in t.lower() for t in system_msgs)
        assert "codex" in c._models_initialized

        # Only history files should remain
        assert not (work_dir / "handoff-claude.md").exists()
        assert not (work_dir / "handoff-codex.md").exists()
        assert (work_dir / "handoffs" / "claude").exists()
        assert (work_dir / "handoffs" / "codex").exists()

    async def test_sequential_relay_second_can_use_cross(self, tmp_path):
        """After relaying claude, codex can still use cross tier because claude restarted."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh claude"),
                _ok(_VALID_HANDOFF_BODY),
            ],
            codex_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh codex")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)

        # Relay claude first
        await c.handle_input("/relay @claude", ui)

        # Set codex pressure to cross range
        c._yield_pressure["codex"] = 75.0
        ui.room_entries.clear()

        # Relay codex — cross tier should be available because claude restarted
        await c.handle_input("/relay @codex", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed codex" in t.lower() for t in system_msgs)
        assert any("tier: cross" in t.lower() for t in system_msgs)


# ── /relay @both: shared handoff, parallel restart ────────


@pytest.mark.asyncio
class TestRelayBoth:
    async def test_both_no_sessions_shows_error(self, tmp_path):
        c, _, _, ui, _ = _make_relay_botference(tmp_path)
        await c.handle_input("/relay @both", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("no active session" in t.lower() for t in system_msgs)

    async def test_both_single_session_falls_back_to_single_relay(self, tmp_path):
        c, claude, codex, ui, _ = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()
        await c.handle_input("/relay @both", ui)
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relaying it alone" in t.lower() for t in system_msgs)
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert len(codex.send_calls) == 0

    async def test_both_shared_handoff_single_generation(self, tmp_path):
        """One handoff generation bootstraps both fresh sessions."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
            codex_responses=[_ok("init"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)
        ui.room_entries.clear()

        await c.handle_input("/relay @both", ui)

        # Exactly one LLM generation (author = claude via tie-break); the
        # peer's doc reuses the same body under tier "cross".
        assert len(claude.resume_calls) == 1
        assert len(codex.resume_calls) == 0

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude (tier: self)" in t.lower() for t in system_msgs)
        assert any("relayed codex (tier: cross)" in t.lower() for t in system_msgs)

        # Both restarted fresh (init + restart sends each)
        assert len(claude.send_calls) == 2
        assert len(codex.send_calls) == 2
        assert "claude" in c._models_initialized
        assert "codex" in c._models_initialized

        # History docs written for both, sharing the generated body
        for model, tier in (("claude", "self"), ("codex", "cross")):
            history = list((work_dir / "handoffs" / model).iterdir())
            assert len(history) == 1
            content = history[0].read_text()
            assert f"model: {model}" in content
            assert f"generation_tier: {tier}" in content
            assert "Test relay objective" in content

    async def test_both_degraded_author_uses_mechanical(self, tmp_path):
        """When even the healthiest agent is >= cross max, no LLM is asked."""
        c, claude, codex, ui, _ = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok("fresh")],
            codex_responses=[_ok("init"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)
        c._yield_pressure["claude"] = 95.0
        c._yield_pressure["codex"] = 97.0
        ui.room_entries.clear()

        await c.handle_input("/relay @both", ui)

        assert len(claude.resume_calls) == 0
        assert len(codex.resume_calls) == 0
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude (tier: mechanical)" in t.lower() for t in system_msgs)
        assert any("relayed codex (tier: mechanical)" in t.lower() for t in system_msgs)

    async def test_both_records_relay_provenance(self, tmp_path):
        c, claude, codex, ui, _ = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
            codex_responses=[_ok("init"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)
        await c.handle_input("/relay @both", ui)

        snap = c.status_snapshot()
        assert snap.claude_last_relay_tier == "self"
        assert snap.codex_last_relay_tier == "cross"
        assert snap.claude_last_relay_at
        assert snap.codex_last_relay_at

    async def test_provenance_survives_persist_restore(self, tmp_path):
        c, claude, codex, ui, _ = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok(_VALID_HANDOFF_BODY), _ok("fresh")],
            codex_responses=[_ok("init"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("@codex hello", ui)
        await c.handle_input("/relay @both", ui)

        # Round-trip through the persisted payload into a fresh controller
        payload = c._session_payload()
        c2 = Botference(
            claude=MockAdapter([_ok("x")]), codex=MockAdapter([_ok("x")]),
            system_prompt="Test prompt", task="Test task", paths=c.paths,
        )
        c2._restore_from_payload(payload)
        snap = c2.status_snapshot()
        assert snap.claude_last_relay_tier == "self"
        assert snap.codex_last_relay_tier == "cross"


# ── Recency semantics: updated_at means activity, not persistence ──


@pytest.mark.asyncio
class TestRecencySemantics:
    async def test_persist_without_activity_keeps_updated_at(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude hello", ui)
        stamp = c.updated_at
        c._persist_session()  # no new transcript entries, no rename
        assert c.updated_at == stamp

    async def test_restore_then_persist_keeps_updated_at(self, tmp_path):
        """Opening (resuming) a chat must not bump its recency."""
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude hello", ui)
        payload = c._session_payload()
        stamp = payload["updated_at"]

        c2, _, _, _ = _make_botference()
        c2._restore_from_payload(payload)
        c2._persist_session()
        assert c2.updated_at == stamp

    async def test_rename_counts_as_activity(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude hello", ui)
        before = (len(c.transcript.entries), c.custom_title)
        c.custom_title = "renamed"
        c._persist_session()
        assert c._persisted_activity != before
        assert c._persisted_activity == (len(c.transcript.entries), "renamed")

    def test_panel_orders_by_updated_at_not_mtime(self):
        """A chat merely OPENED (fresh mtime) must not outrank one recently
        messaged (fresh updated_at)."""
        c, _, _, _ = _make_botference()
        rows = [
            (2000.0, "s-opened", "Opened", "2026-08-01T00:00:00Z"),
            (1000.0, "s-messaged", "Messaged", "2026-08-05T00:00:00Z"),
        ]
        sessions = c._panel_sessions(rows)
        assert [s.session_id for s in sessions] == ["s-messaged", "s-opened"]

    def test_panel_mtime_fallback_when_updated_at_missing(self):
        c, _, _, _ = _make_botference()
        rows = [
            (1_754_000_000.0, "older", "Older", ""),
            (1_754_000_100.0, "newer", "Newer", ""),
        ]
        sessions = c._panel_sessions(rows)
        assert [s.session_id for s in sessions] == ["newer", "older"]


# ── Task 6: Mechanical handoff generation ─────────────────


@pytest.mark.asyncio
class TestMechanicalHandoff:
    """Mechanical handoff generation from controller state alone."""

    def test_mechanical_returns_valid_body(self):
        """Mechanical generation produces a body with all required headings."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "Build the thing")
        c.transcript.add("claude", "Sure, I can help with that")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Must contain all required section headings
        for heading in [
            "## Objective",
            "## Resolved Decisions",
            "## Open Questions",
            "## Positions In Play",
            "### Converging",
            "### Contested",
            "## Constraints",
            "## Current Thread",
            "## Response Obligation",
            "## Decision Criteria",
            "## Next Action",
        ]:
            assert heading in body, f"Missing heading: {heading}"

    def test_mechanical_body_passes_validation(self):
        """Mechanical body + controller frontmatter passes full validation."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "Build the thing")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None

        from datetime import datetime, timezone
        from handoff import build_frontmatter, validate_handoff
        fm = build_frontmatter(
            model="claude", session_id="test-sess",
            created="2026-03-30T12:00:00Z",
            room_mode="public", lead="auto",
            yield_pct=95.0, context_tokens=180000,
            context_window=200000, generation_tier="mechanical",
        )
        result = validate_handoff(fm + "\n" + body)
        assert result.valid is True, f"Validation errors: {result.errors}"

    def test_mechanical_derives_objective_from_task(self):
        """Objective section uses the task when available."""
        c, _, _, _ = _make_botference()
        c.task = "Design a REST API for widgets"
        c.transcript.add("user", "let's start")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        assert "REST API" in body or "widgets" in body

    def test_mechanical_derives_objective_from_transcript(self):
        """Objective from transcript when task is empty."""
        c, _, _, _ = _make_botference()
        c.task = ""
        c.transcript.add("user", "We need to refactor the auth module")
        c.transcript.add("claude", "I can help with that")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        assert "refactor" in body.lower() or "auth" in body.lower()

    def test_mechanical_preserves_constraints(self):
        """Explicit user constraints are preserved."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "We must use Python and must not use async")
        c.transcript.add("claude", "Understood")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        assert "must use Python" in body or "Python" in body
        assert "must not use async" in body or "async" in body

    def test_mechanical_extracts_open_questions(self):
        """Unresolved questions from transcript appear in Open Questions."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "Which database should we use?")
        c.transcript.add("claude", "I'd suggest Postgres or SQLite")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # The open question about database should be captured
        assert "database" in body.lower() or "Database" in body

    def test_mechanical_includes_recent_positions(self):
        """Recent attributed positions appear in Positions In Play."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "How should we structure the API?")
        c.transcript.add("claude", "I think we should use REST with versioning")
        c.transcript.add("codex", "GraphQL would be more flexible")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Positions should be attributed
        assert "Claude" in body or "claude" in body
        assert "Codex" in body or "codex" in body

    def test_mechanical_current_thread_from_tail(self):
        """Current Thread uses topic from recent turns."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "Let's talk about authentication")
        c.transcript.add("claude", "OK, for auth we could use JWT")
        c.transcript.add("user", "Now let's discuss the deployment strategy")
        c.transcript.add("claude", "For deployment, I suggest Docker")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Current thread should reflect the most recent topic
        assert "deployment" in body.lower() or "Docker" in body

    def test_mechanical_response_obligation(self):
        """Response Obligation states what the fresh model should do."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "What's the best caching strategy?")
        c.transcript.add("claude", "Let me think about this")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Should have some response obligation content
        obj_start = body.index("## Response Obligation")
        next_section = body.index("## Decision Criteria")
        obligation = body[obj_start:next_section].strip()
        assert len(obligation) > len("## Response Obligation")

    def test_mechanical_next_action(self):
        """Next Action has a concrete first step."""
        c, _, _, _ = _make_botference()
        c.transcript.add("user", "Build a REST API")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Next Action should have content
        action_start = body.index("## Next Action")
        action_text = body[action_start + len("## Next Action"):].strip()
        assert len(action_text) > 0

    def test_mechanical_empty_transcript_still_valid(self):
        """Mechanical handoff with no transcript produces valid document."""
        c, _, _, _ = _make_botference()
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None

        from handoff import build_frontmatter, validate_handoff
        fm = build_frontmatter(
            model="claude", session_id="s",
            created="2026-03-30T12:00:00Z",
            room_mode="public", lead="auto",
            yield_pct=95.0, context_tokens=0,
            context_window=200000, generation_tier="mechanical",
        )
        result = validate_handoff(fm + "\n" + body)
        assert result.valid is True, f"Validation errors: {result.errors}"

    def test_mechanical_includes_mode_and_lead(self):
        """Mechanical handoff reflects current room mode and lead."""
        c, _, _, _ = _make_botference()
        c.mode = RoomMode.DRAFT
        c.lead = "@codex"
        c.transcript.add("user", "hello")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        assert "draft" in body.lower()

    async def test_mechanical_relay_end_to_end(self, tmp_path):
        """Full relay using mechanical tier writes valid files."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("init"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        # Set pressure to mechanical range
        c._yield_pressure["claude"] = 95.0
        ui.room_entries.clear()

        await c.handle_input("/relay @claude", ui)

        # Should succeed with mechanical tier
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: mechanical" in t.lower() for t in system_msgs)

        # History file exists and is valid
        from handoff import validate_handoff
        history = next((work_dir / "handoffs" / "claude").iterdir()).read_text()
        result = validate_handoff(history)
        assert result.valid is True, f"Validation errors: {result.errors}"
        assert "generation_tier: mechanical" in history
        assert not (work_dir / "handoff-claude.md").exists()

    async def test_mechanical_fallback_from_failed_self(self, tmp_path):
        """When self tier fails, mechanical fallback succeeds."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            # init OK, self-authored returns bad body
            claude_responses=[_ok("init"), _ok("garbage with no headings"), _ok("fresh")],
        )
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()

        await c.handle_input("/relay @claude", ui)

        # Should succeed via mechanical fallback
        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("relayed claude" in t.lower() for t in system_msgs)
        assert any("tier: mechanical" in t.lower() for t in system_msgs)

        from handoff import validate_handoff
        history = next((work_dir / "handoffs" / "claude").iterdir()).read_text()
        assert validate_handoff(history).valid is True
        assert not (work_dir / "handoff-claude.md").exists()

    def test_mechanical_tail_entries_limited(self):
        """Mechanical handoff uses tail of transcript, not entire history."""
        c, _, _, _ = _make_botference()
        # Add many entries
        for i in range(50):
            c.transcript.add("user", f"Message {i}")
            c.transcript.add("claude", f"Response {i}")
        c._models_initialized.add("claude")

        body = c._relay_generate_mechanical("claude")
        assert body is not None
        # Should not contain very early messages verbatim
        assert "Message 0" not in body
        # But should reference recent ones
        assert "Message 49" in body or "Response 49" in body


# ── Task 7: Bootstrap from handoff safely ─────────────────


class TestContextAfter:
    """Transcript.context_after filters entries by turn_index."""

    def test_returns_entries_after_boundary(self):
        t = Transcript()
        t.add("user", "before relay")
        t.add("claude", "pre-relay response")
        boundary = t.entries[-1].turn_index
        t.add("user", "after relay")
        t.add("codex", "post-relay codex")

        result = t.context_after(boundary)
        assert "after relay" in result
        assert "post-relay codex" in result
        assert "before relay" not in result
        assert "pre-relay response" not in result

    def test_returns_all_when_boundary_minus_one(self):
        t = Transcript()
        t.add("user", "first")
        t.add("claude", "second")
        result = t.context_after(-1)
        assert "first" in result
        assert "second" in result

    def test_empty_transcript(self):
        t = Transcript()
        result = t.context_after(-1)
        # Should still have ROOM_ROLE_SUFFIX
        assert result.strip() != ""

    def test_no_entries_after_boundary(self):
        t = Transcript()
        t.add("user", "only msg")
        boundary = t.entries[-1].turn_index
        result = t.context_after(boundary)
        assert "only msg" not in result


@pytest.mark.asyncio
class TestBootstrapFromHandoff:
    """Task 7: relay bootstrap is immediate and in-process only."""

    async def test_relay_immediately_bootstraps_on_success(self, tmp_path):
        """Successful relay immediately starts the fresh session and keeps only history."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh session response"),
            ],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        assert len(claude.send_calls) == 2
        assert "claude" in c._models_initialized
        assert not (work_dir / "handoff-claude.md").exists()
        history_dir = work_dir / "handoffs" / "claude"
        assert any(history_dir.iterdir()), "history copy should be preserved"

    async def test_failed_immediate_bootstrap_persists_diagnostic_handoff(self, tmp_path):
        """If the immediate restart fails, relay leaves a diagnostic live handoff."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
            ],
        )
        await c.handle_input("@claude hello", ui)

        original_send = claude.send

        async def fail_second_send(prompt):
            if len(claude.send_calls) >= 1:
                raise RuntimeError("connection failed")
            return await original_send(prompt)

        claude.send = fail_second_send
        await c.handle_input("/relay @claude", ui)

        live_file = work_dir / "scratch" / c.session_id / "handoff-claude.md"
        assert live_file.exists(), "failure should preserve a diagnostic handoff"
        assert "claude" not in c._models_initialized

    async def test_retry_after_failed_relay_uses_pending_handoff(self, tmp_path):
        """A retry in the same process consumes pending relay state, not the file."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh response"),
            ],
        )
        await c.handle_input("@claude hello", ui)

        original_send = claude.send

        async def fail_second_send(prompt):
            if len(claude.send_calls) >= 1:
                raise RuntimeError("connection failed")
            return await original_send(prompt)

        claude.send = fail_second_send
        await c.handle_input("/relay @claude", ui)

        live_file = work_dir / "scratch" / c.session_id / "handoff-claude.md"
        assert live_file.exists()

        claude.send = original_send
        ui.room_entries.clear()
        await c.handle_input("@claude continue", ui)

        assert "--- Handoff ---" in claude.send_calls[-1]
        assert not live_file.exists(), "successful retry clears the diagnostic handoff"
        assert "claude" in c._models_initialized

    async def test_relay_prompt_includes_handoff(self, tmp_path):
        """Immediate relay restart prompt contains the handoff document."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh response"),
            ],
        )
        await c.handle_input("@claude hello", ui)
        claude.send_calls.clear()
        await c.handle_input("/relay @claude", ui)

        assert len(claude.send_calls) >= 1
        prompt = claude.send_calls[-1]
        assert "--- Handoff ---" in prompt
        assert "## Objective" in prompt

    async def test_relay_excludes_pre_relay_history(self, tmp_path):
        """Immediate relay restart does not include pre-relay transcript entries."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh response"),
            ],
        )
        await c.handle_input("@claude tell me about unicorns", ui)
        claude.send_calls.clear()
        await c.handle_input("/relay @claude", ui)

        prompt = claude.send_calls[-1]
        assert "unicorns" not in prompt, "pre-relay history must be excluded"

    async def test_post_relay_message_uses_resume_not_send(self, tmp_path):
        """After a successful relay, the next user message continues the fresh session."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh response"),
                _ok("follow-up"),
            ],
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/relay @claude", ui)

        claude.send_calls.clear()
        claude.resume_calls.clear()
        await c.handle_input("@claude continue", ui)

        assert claude.send_calls == []
        assert len(claude.resume_calls) == 2 or len(claude.resume_calls) == 1
        assert "claude" in c._models_initialized

    async def test_bootstrap_without_handoff_works_normally(self, tmp_path):
        """First bootstrap without any relay/handoff works as before."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("hello response")],
        )

        live_file = work_dir / "handoff-claude.md"
        assert not live_file.exists()

        await c.handle_input("@claude hello", ui)

        # Normal bootstrap — no handoff in prompt
        assert len(claude.send_calls) == 1
        assert "--- Handoff ---" not in claude.send_calls[0]
        assert "claude" in c._models_initialized

    async def test_relay_shows_restarting_label(self, tmp_path):
        """Immediate relay restart should say 'Restarting', not 'Resuming'."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("init"),
                _ok(_VALID_HANDOFF_BODY),
                _ok("fresh response"),
            ],
        )
        await c.handle_input("@claude hello", ui)
        ui.room_entries.clear()
        await c.handle_input("/relay @claude", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("Restarting claude" in t for t in system_msgs)

    async def test_fresh_start_ignores_persisted_live_handoff_file(self, tmp_path):
        """A new controller instance must not auto-load a persisted handoff file."""
        c, claude, codex, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[
                _ok("fresh response"),
            ],
            codex_responses=[_ok("codex init")],
        )
        live_file = work_dir / "handoff-claude.md"
        live_file.write_text("---\nmodel: claude\n---\n\n## Objective\nstale\n", encoding="utf-8")

        await c.handle_input("@claude hello", ui)

        assert len(claude.send_calls) == 1
        assert "--- Handoff ---" not in claude.send_calls[0]
        assert live_file.exists(), "fresh sessions should ignore persisted handoff files"

    async def test_ensure_initialized_ignores_persisted_live_handoff_file(self, tmp_path):
        """_ensure_initialized should also ignore persisted live handoff files."""
        c, claude, _, ui, work_dir = _make_relay_botference(
            tmp_path,
            claude_responses=[_ok("fresh response")],
        )
        live_file = work_dir / "handoff-claude.md"
        live_file.write_text("---\nmodel: claude\n---\n\n## Objective\nstale\n", encoding="utf-8")

        result = await c._ensure_initialized("claude", ui)
        assert result is True
        assert "--- Handoff ---" not in claude.send_calls[0]
        assert live_file.exists()


# ── Free-form mode ────────────────────────────────────────


def _ff(text: str, status: str = "continuing", nxt: str = "",
        summary: str = "state", writer: str = "") -> AdapterResponse:
    """AdapterResponse ending in a free-form room footer."""
    payload = {"status": status, "next": nxt, "summary": summary}
    if writer:
        payload["writer"] = writer
    footer = json.dumps(payload)
    return _ok(f"{text}\n\n{footer}")


class TestRoomFooter:
    def test_parse_raw_footer(self):
        f = RoomFooter.parse(
            'Position.\n\n{"status": "continuing", "next": "@codex", '
            '"summary": "debating X"}'
        )
        assert f is not None
        assert f.status == "continuing"
        assert f.next == "@codex"
        assert f.summary == "debating X"

    def test_parse_requires_next_key(self):
        # Caucus footers (no "next") must not parse as room footers.
        f = RoomFooter.parse(
            '{"status": "continue", "handoff_to": "user", '
            '"writer_vote": "none", "summary": "s"}'
        )
        assert f is None

    def test_strip_footer(self):
        text = 'Position.\n\n{"status": "converged", "next": "@user", "summary": "s"}'
        assert RoomFooter.strip_footer(text) == "Position."

    def test_parse_writer_vote(self):
        f = RoomFooter.parse(
            'Position.\n\n{"status": "continuing", "next": "@codex", '
            '"writer": "@claude", "summary": "s"}'
        )
        assert f is not None
        assert f.writer == "@claude"

    def test_writer_defaults_empty(self):
        f = RoomFooter.parse(
            '{"status": "continuing", "next": "@codex", "summary": "s"}'
        )
        assert f is not None
        assert f.writer == ""


class TestFreeFormNextTarget:
    def test_footer_hands_to_other_bot(self):
        r = _ff("Over to you.", nxt="@codex")
        assert free_form_next_target("claude", r.text) == "codex"

    def test_footer_hands_to_user(self):
        r = _ff("Need a decision.", nxt="@user", status="blocked")
        assert free_form_next_target("claude", r.text) == "user"

    def test_footer_self_handoff_opens_floor(self):
        r = _ff("Hmm.", nxt="@claude")
        assert free_form_next_target("claude", r.text) is None

    def test_prose_mention_fallback(self):
        text = "I think @codex should check the schema."
        assert free_form_next_target("claude", text) == "codex"

    def test_no_mention_opens_floor(self):
        assert free_form_next_target("claude", "All done here.") is None

    def test_self_mention_ignored(self):
        text = "As @claude I believe this is right."
        assert free_form_next_target("claude", text) is None


def _make_free_form_botference(
    claude_responses: list[AdapterResponse],
    codex_responses: list[AdapterResponse],
) -> tuple[Botference, MockAdapter, MockAdapter, MockUI]:
    claude = MockAdapter(claude_responses)
    codex = MockAdapter(codex_responses)
    ui = MockUI()
    c = Botference(
        claude=claude, codex=codex,
        system_prompt="Plan an app", task="Build a thing",
    )
    return c, claude, codex, ui


@pytest.mark.asyncio
class TestFreeFormThread:
    async def test_mention_dispatches_other_bot(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex")],
            [_ok("Codex closing thoughts.")],
        )
        await c.handle_input("@claude kick off", ui)

        # Codex got a turn without any user message addressed to it.
        assert len(codex.send_calls) == 1
        speakers = [s for s, _ in ui.room_entries]
        assert "codex" in speakers

    async def test_footer_stripped_from_display_but_kept_in_transcript(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex")],
            [_ok("Codex closing.")],
        )
        await c.handle_input("@claude kick off", ui)

        claude_display = [t for s, t in ui.room_entries if s == "claude"]
        assert claude_display and '"next"' not in claude_display[0]
        transcript_claude = [e.text for e in c.transcript.entries
                             if e.speaker == "claude"]
        assert '"next"' in transcript_claude[0]

    async def test_no_handoff_means_single_reply(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ok("Claude has nothing to hand off.")],
            [_ok("Codex should never speak.")],
        )
        await c.handle_input("@claude kick off", ui)
        assert codex.send_calls == []
        assert codex.resume_calls == []

    async def test_user_handoff_ends_thread(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Your call.", nxt="@user", status="blocked")],
            [_ok("Codex should never speak.")],
        )
        await c.handle_input("@claude kick off", ui)
        assert codex.send_calls == []

    async def test_budget_exhaustion_forces_handoff(self):
        # Both bots always hand off to each other; only the budget stops them.
        ping = [_ff(f"claude turn {i}", nxt="@codex") for i in range(20)]
        pong = [_ff(f"codex turn {i}", nxt="@claude") for i in range(20)]
        c, claude, codex, ui = _make_free_form_botference(ping, pong)
        await c.handle_input("@claude kick off", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("granting one extension" in m for m in system_msgs)
        assert any("budget exhausted" in m for m in system_msgs)
        # Cascade turns (excluding the seeding claude reply) are capped at
        # base + extension.
        bot_entries = [s for s, _ in ui.room_entries if s in ("claude", "codex")]
        assert len(bot_entries) - 1 == (
            _FREE_FORM_MAX_BOT_TURNS + _FREE_FORM_EXTENSION_TURNS
        )

    async def test_pending_input_pauses_thread(self):
        ping = [_ff(f"claude turn {i}", nxt="@codex") for i in range(5)]
        pong = [_ff(f"codex turn {i}", nxt="@claude") for i in range(5)]
        c, claude, codex, ui = _make_free_form_botference(ping, pong)
        c.pending_input_check = lambda: True
        await c.handle_input("@claude kick off", ui)

        system_msgs = [t for s, t in ui.room_entries if s == "system"]
        assert any("paused" in m for m in system_msgs)
        # The seeding reply happened, but no cascade turns ran.
        assert codex.send_calls == []

    async def test_no_footer_no_mention_returns_floor_to_user(self):
        # Turn-based is the degenerate case: a reply with no handoff simply
        # ends the exchange.
        c, claude, codex, ui = _make_free_form_botference(
            [_ok("Plain reply, no footer, no mention.")],
            [_ok("Codex should never speak.")],
        )
        await c.handle_input("@claude kick off", ui)
        assert codex.send_calls == []
        assert codex.resume_calls == []


LONG_CLAIM = (
    "The deployment bound in the plan is 12 kN and the analytic model in "
    "section three is the one that produced it, so the margin quoted in the "
    "summary is conservative by a factor of about two; nothing further is "
    "needed before the build starts, and the remaining schedule risk sits "
    "entirely in the procurement of the hinge assemblies rather than in any "
    "of the analysis we have been arguing about here today."
)


def _with_source(c, tmp_path):
    """Give the room something a claim can actually be checked against."""
    f = tmp_path / "bound.md"
    f.write_text("The measured deployment bound is 12 kN.\n")
    c._attachments = [{"kind": "file", "title": "bound.md", "path": str(f)}]
    return f


@pytest.mark.asyncio
class TestConvergenceVerification:
    """One check at convergence — the claim against the SOURCE, not a second
    opinion. See room_prompts.verification_preamble on why."""

    async def test_converged_runs_one_turn_addressed_to_the_counterpart(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("Confirmed: the file says 12 kN.")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        # codex wrote the last claim, so CLAUDE checks it — nobody audits
        # their own sentence
        assert len(claude.resume_calls) == 1
        envelope = claude.resume_calls[0]
        assert "Verify these claims against the sources named below" in envelope
        assert "bound.md" in envelope
        assert any("asking claude to check the claims" in t
                   for s, t in ui.room_entries if s == "system")

    async def test_the_envelope_carries_the_claims_and_not_the_thread(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("SECRET-THREAD-CHATTER from claude.", nxt="@codex"), _ok("Confirmed.")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        envelope = claude.resume_calls[0]
        assert "SECRET-THREAD-CHATTER" not in envelope
        assert "kick off" not in envelope
        assert LONG_CLAIM[:40] in envelope, "the claim itself IS the envelope"
        assert '"status"' not in envelope, "the room footer is flow control, not a claim"

    async def test_the_reply_is_badged_in_the_transcript(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("Confirmed: the file says 12 kN.")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        last = c.transcript.entries[-1]
        assert last.speaker == "claude"
        assert last.text.startswith(VERIFICATION_BADGE)
        assert "Confirmed: the file says 12 kN." in last.text

    async def test_a_badge_the_model_wrote_itself_is_not_doubled(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"),
             _ok(f"{VERIFICATION_BADGE}\nConfirmed.")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        assert c.transcript.entries[-1].text.count(VERIFICATION_BADGE) == 1

    async def test_a_short_sign_off_is_not_a_claim(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("never spoken")],
            [_ff("Agreed, ship it.", nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        assert claude.resume_calls == []

    async def test_no_source_means_no_check(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("never spoken")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        c._attachments = []
        await c.handle_input("@claude kick off", ui)
        assert claude.resume_calls == []

    async def test_not_converged_means_no_check(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("never spoken")],
            [_ff(LONG_CLAIM, nxt="@user", status="blocked")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        assert claude.resume_calls == []

    async def test_verify_off_means_no_check(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude opening.", nxt="@codex"), _ok("never spoken")],
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
        )
        _with_source(c, tmp_path)
        c._run_verify("off", ui)
        assert c.verify_enabled is False
        await c.handle_input("@claude kick off", ui)
        assert claude.resume_calls == []

    async def test_a_counterpart_not_in_the_room_is_not_started_for_this(self, tmp_path):
        # claude alone: starting codex would cost a whole initial prompt whose
        # backfill is the very discussion the check must not have seen
        c, claude, codex, ui = _make_free_form_botference(
            [_ff(LONG_CLAIM, nxt="@user", status="converged")],
            [_ok("codex should never speak")],
        )
        _with_source(c, tmp_path)
        await c.handle_input("@claude kick off", ui)
        assert codex.send_calls == []
        assert codex.resume_calls == []

    async def test_verify_toggles_and_persists(self, tmp_path):
        c, claude, codex, ui = _make_free_form_botference([_ok("x")], [_ok("y")])
        assert c.verify_enabled is True
        c._run_verify("off", ui)
        assert c.verify_enabled is False
        c._run_verify("on", ui)
        assert c.verify_enabled is True
        c._run_verify("", ui)
        assert any("Verification: on" in t for s, t in ui.room_entries if s == "system")
        c._run_verify("sideways", ui)
        assert any("Usage: /verify" in t for s, t in ui.room_entries if s == "system")


def _bf(text: str, status: str = "continuing", nxt: str = "",
        build: str = "") -> AdapterResponse:
    """AdapterResponse ending in a build-thread footer."""
    payload = {"status": status, "next": nxt, "summary": "s"}
    if build:
        payload["build"] = build
    return _ok(f"{text}\n\n{json.dumps(payload)}")


def _build_room(tmp_path, claude, codex, *, test_cmd: str):
    (tmp_path / "botference").mkdir(exist_ok=True)
    (tmp_path / "botference" / "project.json").write_text(
        json.dumps({"test": test_cmd}), encoding="utf-8")
    c, _, _, ui = _make_botference(
        claude_responses=claude, codex_responses=codex, tmp_path=tmp_path)
    builder = MockAdapter([_ok("built it")])
    c._make_builder = lambda spec: builder  # type: ignore[method-assign]
    return c, ui


@pytest.mark.asyncio
class TestBuildThread:
    async def test_a_building_footer_lifts_the_caps_until_done_with_tests_passing(
        self, tmp_path,
    ):
        # 13 bot-to-bot turns: past the 6 + 3 a conversation gets
        claude = [_bf("Starting a long build.\nsummon: [logic] write it",
                      nxt="@codex", build="building")]
        codex = []
        for i in range(6):
            codex.append(_bf(f"codex {i}", nxt="@claude", build="reviewing"))
            claude.append(_bf(f"claude {i}", nxt="@codex", build="building"))
        codex.append(_bf("All good.", status="converged", nxt="@user", build="done"))
        c, ui = _build_room(tmp_path, claude, codex, test_cmd="true")

        await c.handle_input("@claude build the thing", ui)

        system = [t for sp, t in ui.room_entries if sp == "system"]
        assert any(t.startswith("Claude started a build") for t in system)
        assert any(t.startswith("Build done after 13 turns") for t in system)
        assert "Tests passed: true" in system
        assert not any("budget" in t for t in system)
        assert c._build is None

    async def test_done_is_refused_when_the_tests_fail(self, tmp_path):
        claude = [_bf("summon: [ui] draw it", nxt="@codex", build="building")]
        codex = [
            _bf("Looks done.", status="converged", nxt="@user", build="done"),
            _bf("Stuck on the failure.", status="blocked", nxt="@user"),
        ]
        c, ui = _build_room(tmp_path, claude, codex,
                            test_cmd="echo boom-marker; exit 3")

        await c.handle_input("@claude build the thing", ui)

        system = [t for sp, t in ui.room_entries if sp == "system"]
        failed = [t for t in system if t.startswith("Tests failed")]
        assert failed and "boom-marker" in failed[0] and "exited 3" in failed[0]
        assert "Done refused; the thread continues." in system
        assert not any(t.startswith("Build done") for t in system)
        assert any("Build not done" in e.text for e in c.transcript.entries)
        assert any(t.startswith("Build thread stopped: Codex is blocked") for t in system)

    async def test_the_clock_comes_from_project_json(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_BUILD_HOURS", raising=False)
        (tmp_path / "botference").mkdir()
        (tmp_path / "botference" / "project.json").write_text(
            json.dumps({"build_hours": 2}), encoding="utf-8")
        from botference import _build_hours_default
        assert _build_hours_default(tmp_path) == 2.0
        monkeypatch.setenv("BOTFERENCE_BUILD_HOURS", "3")
        assert _build_hours_default(tmp_path) == 3.0


@pytest.mark.asyncio
class TestAllowAlways:
    async def test_allow_always_saves_the_root_to_project_json(self, tmp_path):
        project = tmp_path / "proj"
        project.mkdir()
        outside = (tmp_path / "shared").resolve()
        c, claude, codex, ui = _make_botference(
            claude_responses=[
                _ok(f'<write-access-request path="{outside}" reason="shared assets" />'),
                _ok("Done."),
            ],
            tmp_path=project,
        )
        ui.permission_responses = ["always"]

        await c.handle_input("@claude update the app", ui)

        data = json.loads((project / "botference" / "project.json").read_text())
        assert str(outside) in data["write_roots"]["plan"]
        assert str(outside) in data["write_roots"]["build"]
        # the roots in force before the grant stay (a new project.json
        # replaces the default roots rather than adding to them)
        assert "work" in data["write_roots"]["plan"]
        assert "." in data["write_roots"]["plan"]
        assert outside in c._plan_write_roots()


@pytest.mark.asyncio
class TestWriterConsensus:
    async def test_matching_votes_set_lead(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude should write.", nxt="@codex", writer="@claude")],
            [_ff("Agreed.", nxt="@user", status="converged", writer="@claude")],
        )
        assert c.lead == "auto"
        await c.handle_input("@claude who writes?", ui)
        assert c.lead == "@claude"
        assert any("Writer consensus" in t for _, t in ui.room_entries)

    async def test_single_vote_does_not_set_lead(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("I'd take it.", nxt="@codex", writer="@claude")],
            [_ff("Still thinking.", nxt="@user")],
        )
        await c.handle_input("@claude who writes?", ui)
        assert c.lead == "auto"

    async def test_split_votes_do_not_set_lead(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("I'd take it.", nxt="@codex", writer="@claude")],
            [_ff("No, me.", nxt="@user", writer="@codex")],
        )
        await c.handle_input("@claude who writes?", ui)
        assert c.lead == "auto"

    async def test_manual_lead_not_overridden(self):
        c, claude, codex, ui = _make_free_form_botference(
            [_ff("Claude writes.", nxt="@codex", writer="@claude")],
            [_ff("Agreed.", nxt="@user", status="converged", writer="@claude")],
        )
        c.lead = "@codex"
        await c.handle_input("@claude who writes?", ui)
        assert c.lead == "@codex"

    async def test_latest_vote_wins_then_consensus(self):
        c, claude, codex, ui = _make_free_form_botference(
            [
                _ff("Me first.", nxt="@codex", writer="@claude"),
                _ff("Actually you take it.", nxt="@user",
                    status="converged", writer="@codex"),
            ],
            [_ff("I'll write.", nxt="@claude", writer="@codex")],
        )
        await c.handle_input("@claude who writes?", ui)
        assert c.lead == "@codex"


@pytest.mark.asyncio
class TestFreeFormResume:
    async def test_resumed_session_gets_protocol_note(self):
        # Session created turn-based, with both models holding native sessions.
        c1, claude1, codex1, ui1 = _make_botference()
        await c1.handle_input("@all hello", ui1)
        payload = c1._session_payload()
        assert payload["models_initialized"]

        c2 = Botference(
            claude=MockAdapter(), codex=MockAdapter(),
            system_prompt="", task="",
        )
        c2._restore_from_payload(payload)
        notes = [e.text for e in c2.transcript.entries
                 if e.speaker == "system" and "Free-form mode is active" in e.text]
        assert len(notes) == 1
        # Re-restoring must not duplicate the note.
        c2._restore_from_payload(c2._session_payload())
        notes = [e.text for e in c2.transcript.entries
                 if e.speaker == "system" and "Free-form mode is active" in e.text]
        assert len(notes) == 1

    async def test_fresh_session_gets_no_note(self):
        # No models initialized yet → they'll get the full initial prompt,
        # so no transcript note is needed.
        c1, _, _, _ = _make_botference()
        payload = c1._session_payload()

        c2 = Botference(
            claude=MockAdapter(), codex=MockAdapter(),
            system_prompt="", task="",
        )
        c2._restore_from_payload(payload)
        assert not any("Free-form mode is active" in e.text
                       for e in c2.transcript.entries)


# ── Project suggestion and /project assign ────────────────


def _add_project(tmp_path: Path, slug: str, title: str) -> None:
    pdir = tmp_path / "projects" / slug
    pdir.mkdir(parents=True)
    (pdir / "PROJECT.md").write_text(f"# {title}\n", encoding="utf-8")


@pytest.mark.asyncio
class TestProjectSuggestion:
    async def test_first_inbox_message_shows_picker_with_match(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude let's plan the spaceship engine bay", ui)

        assert len(ui.choice_requests) == 1
        _, options = ui.choice_requests[0]
        assert options[0] == "File under Spaceship Engineering"
        assert options[-2] == "Create a new project from this chat"
        assert options[-1] == "Stay in Inbox"

    async def test_picking_project_sets_context(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses = [0]
        await c.handle_input("@claude spaceship engine plans", ui)

        assert c.active_project_id == "spaceship-engineering"
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert c.session_id in str(index)

    async def test_picking_new_project_creates_it(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses = [1]  # options: [file-under, create, stay]
        await c.handle_input("@claude spaceship engine plans", ui)

        assert c.active_project_id
        assert c.active_project_id != "spaceship-engineering"

    async def test_dismissing_picker_stays_in_inbox(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses = [None]
        await c.handle_input("@claude spaceship engine plans", ui)

        assert c.active_project_id == ""

    async def test_no_match_still_offers_create_and_stay(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude unrelated cooking question", ui)

        assert len(ui.choice_requests) == 1
        _, options = ui.choice_requests[0]
        assert options == [
            "Create a new project from this chat", "Stay in Inbox",
        ]

    async def test_second_message_gets_no_picker(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, claude, _, ui = _make_botference(
            claude_responses=[_ok("r1"), _ok("r2")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude spaceship plans", ui)
        await c.handle_input("@claude more spaceship plans", ui)

        assert len(ui.choice_requests) == 1

    async def test_filed_chat_suppresses_picker(self, tmp_path):
        # A chat that already has a home is not asked where it lives. The
        # gate is the chat's own filing, not the lens: /project open files
        # the chat you are sitting in, which is what sets both.
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open spaceship-engineering", ui)
        await c.handle_input("@claude spaceship plans", ui)

        assert ui.choice_requests == []

    async def test_browsing_a_project_does_not_suppress_the_picker(self, tmp_path):
        # Merely looking at a project is not filing. An unfiled chat still
        # gets asked where it belongs — otherwise the lens quietly decides.
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.active_project_id = "spaceship-engineering"  # lens only, no filing
        await c.handle_input("@claude spaceship plans", ui)

        assert ui.choice_requests

    async def test_ui_without_picker_gets_text_note(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, _ = _make_botference(tmp_path=tmp_path)

        class BareUI(MockUI):
            request_choice = None  # simulate a UI without picker support
        ui = BareUI()

        await c.handle_input("@claude spaceship engine plans", ui)
        notes = [t for s, t in ui.room_entries
                 if s == "system" and "This chat is in Inbox" in t]
        assert len(notes) == 1
        assert "/project open spaceship-engineering" in notes[0]

    async def test_frontend_that_files_chats_itself_turns_the_question_off(
        self, tmp_path, monkeypatch,
    ):
        # the web council sets this for every controller it starts: its left
        # panel has "Move to project" on each row, so nobody is asked up front
        monkeypatch.setenv("BOTFERENCE_FILING_PROMPT", "0")
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude let's plan the spaceship engine bay", ui)

        assert ui.choice_requests == []
        assert not any("This chat is in Inbox" in t for _, t in ui.room_entries)
        assert c.session_project_id == ""

    async def test_any_other_value_leaves_the_question_on(
        self, tmp_path, monkeypatch,
    ):
        monkeypatch.setenv("BOTFERENCE_FILING_PROMPT", "1")
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude let's plan the spaceship engine bay", ui)

        assert len(ui.choice_requests) == 1


# ── chat lifecycle: /new, /file, /delete + lazy persist ───


@pytest.mark.asyncio
class TestChatLifecycle:
    async def test_lazy_persist_no_file_until_first_message(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("hi")], tmp_path=tmp_path,
        )
        session_file = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        assert not session_file.exists()
        await c.handle_input("@claude hello", ui)
        assert session_file.exists()

    async def test_new_starts_fresh_chat_and_keeps_old_resumable(self, tmp_path):
        c, claude, codex, ui = _make_botference(
            claude_responses=[_ok("first reply"), _ok("second chat reply")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        old_id = c.session_id

        await c.handle_input("/new auth planning", ui)

        assert c.session_id != old_id
        assert c.custom_title == "auth planning"
        assert c.transcript.entries == []
        assert c.claude.session_id == ""
        assert c._models_initialized == set()
        # Old chat is still on disk and resumable.
        assert (tmp_path / "work" / "sessions" / f"{old_id}.json").exists()
        # New chat is lazy — its file appears only after content...
        new_file = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        assert new_file.exists()  # (has a custom title → persisted)

    async def test_new_untitled_does_not_touch_disk(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("first reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/new", ui)
        assert not (tmp_path / "work" / "sessions" / f"{c.session_id}.json").exists()

    async def test_new_keeps_project_context(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("/project open spaceship-engineering", ui)
        await c.handle_input("/new", ui)
        assert c.active_project_id == "spaceship-engineering"

    async def test_file_picker_files_current_chat(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        ui.choice_responses.append(0)
        await c.handle_input("/file", ui)

        prompt, options = ui.choice_requests[-1]
        assert "File this chat" in prompt
        assert any("Spaceship Engineering" in o for o in options)
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert any(e["session_id"] == c.session_id
                   and e["project"] == "spaceship-engineering"
                   for e in index["sessions"])

    async def test_file_with_arg_delegates_to_assign(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/add-to-project spaceship-engineering", ui)
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert any(e["session_id"] == c.session_id for e in index["sessions"])

    async def test_delete_by_prefix_with_confirm(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        first, _, _, ui1 = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await first.handle_input("@claude hello", ui1)
        await first.handle_input("/file spaceship-engineering", ui1)
        victim_id = first.session_id

        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(0)  # "Delete it"
        await c.handle_input(f"/delete {victim_id[:8]}", ui)

        assert not (tmp_path / "work" / "sessions" / f"{victim_id}.json").exists()
        # The project index entry is cleaned up too — no dangling ids.
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert all(e["session_id"] != victim_id for e in index["sessions"])
        assert any("Deleted" in t for _, t in ui.room_entries)

    async def test_delete_confirm_cancel_keeps_chat(self, tmp_path):
        first, _, _, ui1 = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await first.handle_input("@claude hello", ui1)
        victim_id = first.session_id

        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(1)  # "Cancel"
        await c.handle_input(f"/delete {victim_id[:8]}", ui)
        assert (tmp_path / "work" / "sessions" / f"{victim_id}.json").exists()

    async def test_delete_current_chat_rolls_into_new(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        old_id = c.session_id
        ui.choice_responses.append(0)  # confirm
        await c.handle_input(f"/delete {old_id[:8]}", ui)

        assert c.session_id != old_id
        assert c.transcript.entries == []
        assert not (tmp_path / "work" / "sessions" / f"{old_id}.json").exists()

    async def test_delete_current_filed_chat_clears_title_and_stays_gone(self, tmp_path):
        """Deleting the chat you're in (filed in a project, named by the
        small model) must not leave its name in the header/tab, must not be
        saved straight back to disk, and says "Deleted" before "Started"."""
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("/project open spaceship-engineering", ui)
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/file spaceship-engineering", ui)
        c.auto_title = "Anna Gat Childhood"
        c._persist_session()
        old_id = c.session_id
        ui.choice_responses.append(0)  # confirm
        await c.handle_input(f"/delete {old_id[:8]}", ui)

        assert c.session_id != old_id
        assert c.auto_title == ""
        assert c._session_title() != "Anna Gat Childhood"
        assert ui.statuses[-1].title != "Anna Gat Childhood"
        assert not (tmp_path / "work" / "sessions" / f"{old_id}.json").exists()
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert all(e["session_id"] != old_id for e in index["sessions"])
        system = [t for sp, t in ui.room_entries if sp == "system"]
        deleted = next(i for i, t in enumerate(system) if t.startswith("Deleted this chat"))
        started = next(i for i, t in enumerate(system) if t.startswith("Started a new chat"))
        assert deleted < started
        assert "is saved" not in system[started]

    async def test_new_chat_drops_previous_auto_title(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        c.auto_title = "Knee Injury"
        await c.handle_input("/new", ui)
        assert c.auto_title == ""
        assert ui.statuses[-1].title != "Knee Injury"

    async def test_delete_picker_lists_recent_chats(self, tmp_path):
        first, _, _, ui1 = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await first.handle_input("/rename victim chat", ui1)
        await first.handle_input("@claude hello", ui1)

        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.extend([0, 0])  # pick first, then confirm
        await c.handle_input("/delete", ui)
        prompt, options = ui.choice_requests[0]
        assert "Delete which chat" in prompt
        assert any("victim chat" in o for o in options)


@pytest.mark.asyncio
class TestChatArchive:
    """Archive is the reversible half of /delete: the session file moves to
    archive/sessions/ and comes back with /unarchive."""

    async def _saved_chat(self, tmp_path, title="victim chat"):
        first, _, _, ui1 = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await first.handle_input(f"/rename {title}", ui1)
        await first.handle_input("@claude hello", ui1)
        return first.session_id

    async def test_archive_moves_the_file_and_hides_the_chat(self, tmp_path):
        victim_id = await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input(f"/archive {victim_id[:8]}", ui)

        assert not (tmp_path / "work" / "sessions" / f"{victim_id}.json").exists()
        archived = tmp_path / "archive" / "sessions" / f"{victim_id}.json"
        assert archived.exists(), "the chat is still on disk, just archived"
        payload = json.loads(archived.read_text())
        assert payload["session_id"] == victim_id
        # gone from the active listing (what /resume and the sidebar show)
        assert all(
            s.session_id != victim_id
            for s in c.session_store.list_summaries(limit=50)
        )
        assert any("Archived" in t for _, t in ui.room_entries)

    async def test_unarchive_restores_it(self, tmp_path):
        victim_id = await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/archive {victim_id[:8]}", ui)

        await c.handle_input(f"/unarchive {victim_id[:8]}", ui)

        assert (tmp_path / "work" / "sessions" / f"{victim_id}.json").exists()
        assert not (tmp_path / "archive" / "sessions" / f"{victim_id}.json").exists()
        assert any(
            s.session_id == victim_id
            for s in c.session_store.list_summaries(limit=50)
        )

    async def test_archive_picker_lists_recent_chats(self, tmp_path):
        await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(0)

        await c.handle_input("/archive", ui)

        prompt, options = ui.choice_requests[0]
        assert "Archive which chat" in prompt
        assert any("victim chat" in o for o in options)

    async def test_archive_list_shows_archived_chats(self, tmp_path):
        victim_id = await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/archive {victim_id[:8]}", ui)

        await c.handle_input("/archive list", ui)

        listing = [t for _, t in ui.room_entries if "Archived chats:" in t]
        assert listing and "victim chat" in listing[-1]

    async def test_archiving_the_current_chat_rolls_into_a_fresh_one(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        old_id = c.session_id

        await c.handle_input(f"/archive {old_id[:8]}", ui)

        assert c.session_id != old_id
        assert c.transcript.entries == []
        assert not (tmp_path / "work" / "sessions" / f"{old_id}.json").exists()
        # the outgoing chat was saved before it moved — no lost turns
        archived = tmp_path / "archive" / "sessions" / f"{old_id}.json"
        assert archived.exists()
        assert json.loads(archived.read_text())["transcript"]

    async def test_unarchive_never_clobbers_a_live_chat(self, tmp_path):
        victim_id = await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/archive {victim_id[:8]}", ui)
        # another process re-created a chat with the same id meanwhile
        live = tmp_path / "work" / "sessions" / f"{victim_id}.json"
        live.write_text(json.dumps({
            "session_id": victim_id,
            "transcript": [{"speaker": "user", "text": "newer"}],
        }), encoding="utf-8")

        await c.handle_input(f"/unarchive {victim_id[:8]}", ui)

        assert json.loads(live.read_text())["transcript"][0]["text"] == "newer"
        assert (tmp_path / "archive" / "sessions" / f"{victim_id}.json").exists()
        assert any("already exists" in t for _, t in ui.room_entries)

    async def test_archive_tolerates_a_file_another_process_removed(self, tmp_path):
        # Several bridges can share one workspace: a chat listed a moment ago
        # may already be gone. Both layers must degrade, never raise.
        victim_id = await self._saved_chat(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (tmp_path / "work" / "sessions" / f"{victim_id}.json").unlink()

        assert c.session_store.archive(victim_id) is False
        assert c.session_store.unarchive(victim_id) is False
        await c.handle_input(f"/archive {victim_id[:8]}", ui)
        assert any("No chat matched" in t for _, t in ui.room_entries)

    async def test_empty_archive_reports_instead_of_failing(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/unarchive", ui)
        assert any("No archived chats" in t for _, t in ui.room_entries)


@pytest.mark.asyncio
class TestProjectArchive:
    async def test_archive_flips_portfolio_status_and_clears_context(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project open spaceship-engineering", ui)

        await c.handle_input("/project archive spaceship-engineering", ui)

        portfolio = json.loads(
            (tmp_path / "projects" / "portfolio.json").read_text()
        )
        entry = next(p for p in portfolio["projects"]
                     if p["id"] == "spaceship-engineering")
        assert entry["status"] == "archived"
        # the folder is untouched — archiving a project deletes nothing
        assert (tmp_path / "projects" / "spaceship-engineering" / "PROJECT.md").exists()
        # and the room no longer points at a project the user filed away
        assert c.active_project_id == ""
        panel = ui.project_states[-1]
        assert panel.projects[0].status == "archived"

    async def test_unarchive_restores_active_status(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project archive spaceship-engineering", ui)

        await c.handle_input("/project unarchive spaceship-engineering", ui)

        portfolio = json.loads(
            (tmp_path / "projects" / "portfolio.json").read_text()
        )
        entry = next(p for p in portfolio["projects"]
                     if p["id"] == "spaceship-engineering")
        assert entry["status"] == "active"
        assert c.project_store.get("spaceship-engineering").status == "active"

    async def test_archive_preserves_other_portfolio_fields(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        (tmp_path / "projects" / "portfolio.json").write_text(json.dumps({
            "version": 1,
            "projects": [{
                "id": "spaceship-engineering",
                "title": "Spaceship Engineering",
                "status": "active",
                "priority": 2,
                "next_action": "size the engine bay",
            }],
        }), encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)

        await c.handle_input("/project archive spaceship-engineering", ui)

        entry = next(
            p for p in json.loads(
                (tmp_path / "projects" / "portfolio.json").read_text()
            )["projects"] if p["id"] == "spaceship-engineering"
        )
        assert entry["priority"] == 2
        assert entry["next_action"] == "size the engine bay"
        assert entry["status"] == "archived"

    async def test_unknown_project_and_missing_arg_are_reported(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project archive", ui)
        assert any("Usage: /project archive" in t for _, t in ui.room_entries)
        await c.handle_input("/project archive nope", ui)
        assert any("No project matched" in t for _, t in ui.room_entries)


@pytest.mark.asyncio
class TestProjectDelete:
    """/project delete removes the folder, its portfolio + index rows and
    every chat filed in it — after a confirm naming all of that."""

    async def _project_with_chats(self, tmp_path, n=2):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        _add_project(tmp_path, "keeper", "Keeper")
        ids = []
        for i in range(n):
            c, _, _, ui = _make_botference(
                claude_responses=[_ok(f"reply {i}")], tmp_path=tmp_path,
            )
            await c.handle_input("@claude hello", ui)
            await c.handle_input("/file spaceship-engineering", ui)
            ids.append(c.session_id)
        other, _, _, oui = _make_botference(
            claude_responses=[_ok("kept")], tmp_path=tmp_path,
        )
        await other.handle_input("@claude hi", oui)
        await other.handle_input("/file keeper", oui)
        return ids, other.session_id

    async def test_store_delete_project_removes_folder_and_rows(self, tmp_path):
        _add_project(tmp_path, "alpha", "Alpha")
        _add_project(tmp_path, "beta", "Beta")
        store = ProjectStore(tmp_path)
        store.set_status("alpha", "active", title="Alpha")
        store.set_status("beta", "active", title="Beta")
        store.associate_session("alpha", "s1")
        store.associate_session("beta", "s2")
        assert store.delete_project("alpha") == ["s1"]
        assert not (tmp_path / "projects" / "alpha").exists()
        assert (tmp_path / "projects" / "beta" / "PROJECT.md").exists()
        portfolio = json.loads((tmp_path / "projects" / "portfolio.json").read_text())
        assert [p["id"] for p in portfolio["projects"]] == ["beta"]
        assert store.session_index_map() == {"s2": "beta"}
        with pytest.raises(ValueError):
            store.delete_project("../work")
        with pytest.raises(ValueError):
            store.delete_project("")

    async def test_store_delete_project_unlinks_a_symlink_only(self, tmp_path):
        outside = tmp_path / "elsewhere"
        outside.mkdir()
        (outside / "keep.txt").write_text("x", encoding="utf-8")
        (tmp_path / "projects").mkdir()
        (tmp_path / "projects" / "linked").symlink_to(outside)
        ProjectStore(tmp_path).delete_project("linked")
        assert not (tmp_path / "projects" / "linked").exists()
        assert (outside / "keep.txt").exists()

    async def test_delete_confirms_then_removes_everything(self, tmp_path):
        ids, kept_id = await self._project_with_chats(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(0)
        await c.handle_input("/project delete spaceship-engineering", ui)

        prompt, options = ui.choice_requests[-1]
        assert "Spaceship Engineering" in prompt and "2 chats" in prompt
        assert "projects/spaceship-engineering/" in prompt
        assert "cannot be undone" in prompt
        assert options == ["Delete project and 2 chats", "Cancel"]
        sessions = tmp_path / "work" / "sessions"
        for sid in ids:
            assert not (sessions / f"{sid}.json").exists()
        assert (sessions / f"{kept_id}.json").exists()
        assert not (tmp_path / "projects" / "spaceship-engineering").exists()
        assert c.project_store.get("spaceship-engineering") is None
        index = c.project_store.session_index_map()
        assert index == {kept_id: "keeper"}
        assert any("Deleted project “Spaceship Engineering” and 2 chats." in t
                   for _, t in ui.room_entries)

    async def test_cancel_keeps_everything(self, tmp_path):
        ids, _ = await self._project_with_chats(tmp_path, n=1)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(1)
        await c.handle_input("/delete-project spaceship-engineering", ui)
        assert options_of(ui) == ["Delete project and 1 chat", "Cancel"]
        assert (tmp_path / "projects" / "spaceship-engineering").is_dir()
        assert (tmp_path / "work" / "sessions" / f"{ids[0]}.json").exists()

    async def test_deleting_the_project_you_are_in_rolls_into_inbox(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("reply")], tmp_path=tmp_path,
        )
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/file spaceship-engineering", ui)
        old_id = c.session_id
        ui.choice_responses.append(0)
        await c.handle_input("/project delete spaceship-engineering", ui)

        assert c.session_id != old_id
        assert c.session_project_id == "" and c.active_project_id == ""
        assert not (tmp_path / "work" / "sessions" / f"{old_id}.json").exists()
        system = [t for sp, t in ui.room_entries if sp == "system"]
        deleted = next(i for i, t in enumerate(system) if t.startswith("Deleted project"))
        started = next(i for i, t in enumerate(system) if t.startswith("Started a new chat"))
        assert deleted < started

    async def test_headless_needs_the_full_id(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.request_choice = None  # type: ignore[assignment]
        await c.handle_input("/project delete spaceship", ui)
        assert (tmp_path / "projects" / "spaceship-engineering").is_dir()
        assert any("full id" in t for _, t in ui.room_entries)
        await c.handle_input("/project delete spaceship-engineering", ui)
        assert not (tmp_path / "projects" / "spaceship-engineering").exists()

    async def test_unknown_project_and_missing_arg_are_reported(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project delete", ui)
        assert any("Usage: /project delete" in t for _, t in ui.room_entries)
        await c.handle_input("/project delete nope", ui)
        assert any("No project matched" in t for _, t in ui.room_entries)


def options_of(ui):
    return ui.choice_requests[-1][1]


class TestPruneEmpty:
    def test_prunes_only_old_empty_sessions(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        sessions = tmp_path / "work" / "sessions"
        old_empty = sessions / "old-empty.json"
        old_empty.write_text(json.dumps({"transcript": []}), encoding="utf-8")
        os.utime(old_empty, (1_600_000_000, 1_600_000_000))
        fresh_empty = sessions / "fresh-empty.json"
        fresh_empty.write_text(json.dumps({"transcript": []}), encoding="utf-8")
        old_real = sessions / "old-real.json"
        old_real.write_text(
            json.dumps({"transcript": [{"speaker": "user", "text": "hi"}]}),
            encoding="utf-8",
        )
        os.utime(old_real, (1_600_000_000, 1_600_000_000))

        removed = c.session_store.prune_empty()

        assert removed == 1
        assert not old_empty.exists()
        assert fresh_empty.exists()
        assert old_real.exists()


# ── /adopt — native Claude Code chat adoption ─────────────


def _write_native_session(directory: Path, session_id: str, first_user: str,
                          mtime: float) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{session_id}.jsonl"
    lines = [
        json.dumps({"type": "mode", "mode": "normal"}),
        json.dumps({
            "type": "user",
            "message": {"role": "user", "content": "<command-name>/model</command-name>"},
        }),
        json.dumps({
            "type": "user",
            "message": {"role": "user", "content": first_user},
        }),
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.utime(path, (mtime, mtime))


class TestListNativeClaudeSessions:
    def test_lists_newest_first_with_snippets(self, tmp_path):
        from botference import list_native_claude_sessions
        _write_native_session(tmp_path, "aaa-old", "Fix the parser bug", 1_700_000_000)
        _write_native_session(tmp_path, "bbb-new", "Draft the launch plan", 1_700_000_100)
        sessions = list_native_claude_sessions(tmp_path)
        assert [s.session_id for s in sessions] == ["bbb-new", "aaa-old"]
        assert sessions[0].snippet == "Draft the launch plan"

    def test_skips_wrapper_only_and_missing_dir(self, tmp_path):
        from botference import list_native_claude_sessions
        d = tmp_path / "store"
        d.mkdir()
        (d / "junk.jsonl").write_text(
            json.dumps({
                "type": "user",
                "message": {"role": "user", "content": "<local-command-caveat>x"},
            }) + "\n",
            encoding="utf-8",
        )
        assert list_native_claude_sessions(d) == []
        assert list_native_claude_sessions(tmp_path / "nope") == []


def _adopt_setup(tmp_path, claude_responses):
    c, claude, codex, ui = _make_botference(
        claude_responses=claude_responses,
        codex_responses=[_ok("Codex reply")],
        tmp_path=tmp_path,
    )
    store = tmp_path / "native-claude"
    _write_native_session(store, "cafe0001-aaaa", "Refactor the exporter", 1_700_000_100)
    _write_native_session(store, "beef0002-bbbb", "Write the grant proposal", 1_700_000_000)
    c._native_claude_projects_dir = lambda: store
    return c, claude, codex, ui


@pytest.mark.asyncio
class TestAdopt:
    async def test_adopt_via_picker_attaches_and_briefs_room(self, tmp_path):
        handoff = _ff("Handoff: we were refactoring the exporter.",
                      nxt="@user", status="converged", summary="handoff done")
        c, claude, codex, ui = _adopt_setup(tmp_path, [handoff])
        ui.choice_responses.append(0)  # newest first → cafe0001

        await c.handle_input("/adopt", ui)

        assert c.claude.session_id == "cafe0001-aaaa"
        assert "claude" in c._models_initialized
        # Claude was resumed (not sent a fresh initial prompt) with the
        # room/adoption note in context.
        assert claude.send_calls == []
        assert len(claude.resume_calls) == 1
        assert "shared planning room" in claude.resume_calls[0]
        assert "handoff" in claude.resume_calls[0].lower()
        # The handoff landed in the shared transcript for Codex's backfill.
        assert any(e.speaker == "claude" and "exporter" in e.text
                   for e in c.transcript.entries)
        # Footer stripped from the display.
        display = [t for s, t in ui.room_entries if s == "claude"]
        assert display and '"next"' not in display[0]
        prompt, labels = ui.choice_requests[0]
        assert "Adopt" in prompt
        assert any("Refactor the exporter" in label for label in labels)

    async def test_adopt_by_prefix_skips_picker(self, tmp_path):
        c, claude, codex, ui = _adopt_setup(
            tmp_path, [_ff("Handoff.", nxt="@user")],
        )
        await c.handle_input("/adopt beef", ui)
        assert c.claude.session_id == "beef0002-bbbb"
        assert ui.choice_requests == []

    async def test_adopt_guard_when_claude_active(self, tmp_path):
        c, claude, codex, ui = _adopt_setup(tmp_path, [_ok("hi")])
        await c.handle_input("@claude hello", ui)
        await c.handle_input("/adopt", ui)
        assert any("needs a fresh chat" in t for _, t in ui.room_entries)

    async def test_adopt_no_sessions_notice(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c._native_claude_projects_dir = lambda: tmp_path / "empty"
        await c.handle_input("/adopt", ui)
        assert any("No native Claude Code chats" in t for _, t in ui.room_entries)

    async def test_adopt_rolls_back_on_failed_resume(self, tmp_path):
        c, claude, codex, ui = _adopt_setup(
            tmp_path, [_ok("Error: no such session", exit_code=1)],
        )
        ui.choice_responses.append(0)
        await c.handle_input("/adopt", ui)
        assert c.claude.session_id == ""
        assert "claude" not in c._models_initialized
        assert any("Adopt failed" in t for _, t in ui.room_entries)

    async def test_adopt_dismissed_picker_cancels(self, tmp_path):
        c, claude, codex, ui = _adopt_setup(tmp_path, [_ok("unused")])
        ui.choice_responses.append(None)
        await c.handle_input("/adopt", ui)
        assert c.claude.session_id == ""
        assert claude.resume_calls == []
        assert any("cancelled" in t.lower() for _, t in ui.room_entries)


class DeferredAdoptAdapter(MockAdapter):
    """Tmux-transport shape: adoption arms the launch command; the pane
    (and the resumed chat) only comes alive on the first send()."""

    def __init__(self, responses=None):
        super().__init__(responses)
        self.adopted: list[str] = []

    def adopt_native_session(self, session_id: str) -> bool:
        self.adopted.append(session_id)
        return False


@pytest.mark.asyncio
class TestAdoptInteractiveTransport:
    async def test_deferred_adoption_bootstraps_via_send(self, tmp_path):
        c, _, codex, ui = _adopt_setup(
            tmp_path, [_ff("Handoff from the old chat.", nxt="@user")],
        )
        claude = DeferredAdoptAdapter(
            [_ff("Handoff from the old chat.", nxt="@user")],
        )
        c.claude = claude
        ui.choice_responses.append(0)

        await c.handle_input("/adopt", ui)

        assert claude.adopted == ["cafe0001-aaaa"]
        # Deferred transport: the pane starts via send() with the full
        # initial prompt (which backfills the adoption/handoff note).
        assert len(claude.send_calls) == 1
        assert claude.resume_calls == []
        assert "handoff" in claude.send_calls[0].lower()
        assert "claude" in c._models_initialized
        assert any(e.speaker == "claude" and "old chat" in e.text
                   for e in c.transcript.entries)

    async def test_deferred_adoption_rolls_back_on_failure(self, tmp_path):
        c, _, codex, ui = _adopt_setup(tmp_path, [_ok("unused")])
        claude = DeferredAdoptAdapter(
            [_ok("Error: no conversation found", exit_code=1)],
        )
        c.claude = claude
        ui.choice_responses.append(0)

        await c.handle_input("/adopt", ui)

        # Rollback clears the armed resume id (adopt("")).
        assert claude.adopted == ["cafe0001-aaaa", ""]
        assert "claude" not in c._models_initialized
        assert any("Adopt failed" in t for _, t in ui.room_entries)


@pytest.mark.asyncio
class TestProjectAssign:
    async def test_assign_current_chat(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project assign spaceship-engineering", ui)

        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert c.session_id in str(index)
        # Filing the chat you are in moves the working context with it —
        # anything else is undone by the next turn's save.
        assert c.active_project_id == "spaceship-engineering"
        assert any("Filed this chat" in t for s, t in ui.room_entries
                   if s == "system")

    async def test_assign_saved_session_by_prefix(self, tmp_path):
        _add_project(tmp_path, "spaceship-engineering", "Spaceship Engineering")
        c1, _, _, ui1 = _make_botference(tmp_path=tmp_path)
        await c1.handle_input("@claude old chat", ui1)
        old_id = c1.session_id

        c2, _, _, ui2 = _make_botference(tmp_path=tmp_path)
        await c2.handle_input(
            f"/project assign {old_id[:8]} spaceship-engineering", ui2,
        )
        index = json.loads(
            (tmp_path / "projects" / "session-index.json").read_text()
        )
        assert old_id in str(index)

    async def test_assign_unknown_project_errors(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("/project assign no-such-project", ui)
        assert any("No project matched" in t for s, t in ui.room_entries
                   if s == "system")


# ── Filing a chat has to survive the next save ────────────
#
# Membership is resolved payload-first (session-index.json only backfills
# legacy chats), and _persist_session re-stamps BOTH from active_project_id
# after every turn. A filing path that touches only the index is therefore a
# silent no-op for the chat you are in: /file printed success and the move
# reverted seconds later, on the next turn.


def _payload_on_disk(tmp_path: Path, session_id: str) -> dict:
    return json.loads(
        (tmp_path / "work" / "sessions" / f"{session_id}.json").read_text()
    )


def _sessions_under(controller, project_id: str) -> list[str]:
    snapshot = controller.project_panel_snapshot()
    project = next(p for p in snapshot.projects
                   if p.project_id == project_id)
    return [s.session_id for s in project.sessions]


@pytest.mark.asyncio
class TestFilingSticks:
    def _two_projects(self, tmp_path):
        _add_project(tmp_path, "project-a", "Project A")
        _add_project(tmp_path, "project-b", "Project B")

    async def _chat_in_project_a(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("r1"), _ok("r2")], tmp_path=tmp_path,
        )
        await c.handle_input("/project open project-a", ui)
        await c.handle_input("@claude hello", ui)
        return c, ui

    def _assert_filed_under_b(self, tmp_path, c):
        assert c.active_project_id == "project-b"
        assert _payload_on_disk(tmp_path, c.session_id)["project_id"] == "project-b"
        assert c.project_store.session_index_map()[c.session_id] == "project-b"
        assert c.session_store.metadata_index()[c.session_id].project_id == "project-b"
        assert _sessions_under(c, "project-b") == [c.session_id]
        assert _sessions_under(c, "project-a") == []

    async def test_file_with_arg_survives_the_next_turn(self, tmp_path):
        self._two_projects(tmp_path)
        c, ui = await self._chat_in_project_a(tmp_path)

        await c.handle_input("/file project-b", ui)
        await c.handle_input("@claude another turn", ui)  # the save that reverted it

        self._assert_filed_under_b(tmp_path, c)

    async def test_file_picker_survives_the_next_turn(self, tmp_path):
        self._two_projects(tmp_path)
        c, ui = await self._chat_in_project_a(tmp_path)

        project_ids = [p.id for p in c.project_store.list_projects()]
        ui.choice_responses.append(project_ids.index("project-b"))
        await c.handle_input("/file", ui)
        await c.handle_input("@claude another turn", ui)

        self._assert_filed_under_b(tmp_path, c)

    async def test_assign_moves_a_saved_chat_on_disk(self, tmp_path):
        self._two_projects(tmp_path)
        filed, _ = await self._chat_in_project_a(tmp_path)
        old_id = filed.session_id
        assert _payload_on_disk(tmp_path, old_id)["project_id"] == "project-a"

        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/project assign {old_id[:8]} project-b", ui)

        # The payload wins over the index everywhere, so it has to move too.
        assert _payload_on_disk(tmp_path, old_id)["project_id"] == "project-b"
        assert c.project_store.session_index_map()[old_id] == "project-b"
        assert _sessions_under(c, "project-b") == [old_id]
        assert _sessions_under(c, "project-a") == []
        # Filing someone else's chat leaves this room where it was.
        assert c.active_project_id == ""

    async def test_assigned_chat_reopens_in_its_new_project(self, tmp_path):
        self._two_projects(tmp_path)
        filed, _ = await self._chat_in_project_a(tmp_path)
        old_id = filed.session_id

        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input(f"/project assign {old_id[:8]} project-b", ui)
        await c.handle_input(f"/resume {old_id[:8]}", ui)

        assert c.session_id == old_id
        assert c.active_project_id == "project-b"

    async def test_project_clear_unfiles_the_chat(self, tmp_path):
        self._two_projects(tmp_path)
        c, ui = await self._chat_in_project_a(tmp_path)

        await c.handle_input("/project clear", ui)
        await c.handle_input("@claude another turn", ui)

        assert _payload_on_disk(tmp_path, c.session_id)["project_id"] == ""
        # An empty payload project_id falls back to the session index, so a
        # leftover association would keep the chat listed under Project A.
        assert c.session_id not in c.project_store.session_index_map()
        assert _sessions_under(c, "project-a") == []
        assert c.project_panel_snapshot().inbox_session_count == 1


# ── Long-chat stability: replay cap, persistence format, crash log ──


class _BulkRestoreUI(MockUI):
    """MockUI with bulk restore support (like the real InkBridge)."""

    def __init__(self) -> None:
        super().__init__()
        self.restored: list[tuple[str, str, object]] = []

    def restore_entries(self, room: list, *, chunk_size: int = 80) -> None:
        self.restored.extend(room)


class TestReplayCap:
    def _controller_with_history(self, tmp_path, count: int):
        from botference import DisplayRecord

        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c._room_history = [
            DisplayRecord(speaker="claude", text=f"entry {i}")
            for i in range(count)
        ]
        return c

    def test_short_history_replays_in_full(self, tmp_path):
        c = self._controller_with_history(tmp_path, 5)
        ui = _BulkRestoreUI()
        c._replay_restored_session(ui)
        assert len(ui.restored) == 5
        assert ui.restored[0][1] == "entry 0"

    def test_huge_history_replays_only_the_tail(self, tmp_path):
        from botference import _REPLAY_MAX_ENTRIES

        total = _REPLAY_MAX_ENTRIES + 50
        c = self._controller_with_history(tmp_path, total)
        ui = _BulkRestoreUI()
        c._replay_restored_session(ui)

        # Capped tail plus one elision notice at the top.
        assert len(ui.restored) == _REPLAY_MAX_ENTRIES + 1
        speaker, text, _ = ui.restored[0]
        assert speaker == "system"
        assert "50 earlier entries not replayed" in text
        # Most-recent entry always survives.
        assert ui.restored[-1][1] == f"entry {total - 1}"
        # In-memory history is untouched — only the UI replay is capped.
        assert len(c._room_history) == total

    def test_cap_applies_to_per_entry_fallback_ui(self, tmp_path):
        from botference import _REPLAY_MAX_ENTRIES

        total = _REPLAY_MAX_ENTRIES + 10
        c = self._controller_with_history(tmp_path, total)
        ui = MockUI()  # no restore_entries → per-entry replay path
        c._replay_restored_session(ui)
        assert len(ui.room_entries) == _REPLAY_MAX_ENTRIES + 1
        assert "10 earlier entries not replayed" in ui.room_entries[0][1]


@pytest.mark.asyncio
class TestSessionFileFormat:
    async def test_session_file_is_compact_json_and_round_trips(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("naïve reply — ünïcode ✓")],
            tmp_path=tmp_path,
        )
        await c.handle_input("@claude first question", ui)

        session_path = tmp_path / "work" / "sessions" / f"{c.session_id}.json"
        raw = session_path.read_text(encoding="utf-8")
        # Full-session rewrites happen on every room entry; the file must be
        # compact (single JSON line + trailing newline), not pretty-printed.
        assert raw.count("\n") == 1
        payload = json.loads(raw)
        assert payload["session_id"] == c.session_id
        assert any(
            "naïve reply" in entry["text"] for entry in payload["transcript"]
        )


class TestCrashLogRotation:
    def _paths(self, tmp_path):
        return BotferencePaths.resolve(work_dir=tmp_path)

    def test_crash_log_rotates_at_size_cap(self, tmp_path, monkeypatch):
        import session_store

        monkeypatch.setattr(session_store, "_CRASH_LOG_MAX_BYTES", 200)
        paths = self._paths(tmp_path)
        for i in range(5):
            session_store.append_crash_log(
                paths,
                location=f"test.location.{i}",
                session_id="s1",
                exc=ValueError("x" * 120),
            )

        crash = paths.session_crash_log
        rotated = crash.with_name(crash.name + ".1")
        assert rotated.exists()
        assert crash.stat().st_size <= 200 + 1024  # cap plus one entry
        # Every surviving line is intact JSON (rotation never splits a line).
        for line in crash.read_text(encoding="utf-8").splitlines():
            assert json.loads(line)["error_type"] == "ValueError"

    def test_crash_log_below_cap_never_rotates(self, tmp_path):
        import session_store

        paths = self._paths(tmp_path)
        session_store.append_crash_log(
            paths, location="test", session_id="s1", exc=ValueError("boom"),
        )
        crash = paths.session_crash_log
        assert crash.exists()
        assert not crash.with_name(crash.name + ".1").exists()


# ── interrupted model start must not leave a resumable-looking state ──


class CancelOnSendAdapter(MockAdapter):
    """Send is interrupted (task cancellation) before a thread exists."""

    async def send(self, prompt: str) -> AdapterResponse:
        self.send_calls.append(prompt)
        raise asyncio.CancelledError()


class NoThreadAdapter(MockAdapter):
    """Send 'succeeds' but never yields a thread id (killed subprocess)."""

    async def send(self, prompt: str) -> AdapterResponse:
        self.send_calls.append(prompt)
        return self._next()


@pytest.mark.asyncio
class TestInterruptedStart:
    async def test_cancelled_first_send_uninitializes_model(self, tmp_path):
        """An interrupt during the first codex send must not mark codex
        initialized: the next turn would call resume() with no thread and
        die with 'No thread to resume — call send() first'."""
        claude = MockAdapter([_ok("hi")])
        codex = CancelOnSendAdapter()
        ui = MockUI()
        c = Botference(
            claude=claude, codex=codex,
            system_prompt="Plan an app", task="Build a thing",
        )
        with pytest.raises(asyncio.CancelledError):
            await c.handle_input("@codex hello", ui)
        assert "codex" not in c._models_initialized
        assert codex.thread_id == ""

    async def test_send_without_thread_id_uninitializes_codex(self, tmp_path):
        """A start whose process died before emitting thread.started returns
        a response but no thread — codex must be re-sent next turn, not
        resumed."""
        claude = MockAdapter([_ok("hi")])
        codex = NoThreadAdapter([_ok("partial output"), _ok("second turn")])
        ui = MockUI()
        c = Botference(
            claude=claude, codex=codex,
            system_prompt="Plan an app", task="Build a thing",
        )
        await c.handle_input("@codex hello", ui)
        assert "codex" not in c._models_initialized
        # the next codex turn starts fresh instead of resuming a ghost thread
        await c.handle_input("@codex again", ui)
        assert len(codex.send_calls) == 2
        assert codex.resume_calls == []


# ── parallel turns: session-keyed scratch, stale-write guard, set_status ──
#
# Since 2026-08-24 the Discuss plugin runs a POOL of bridge children against
# one workspace and one project (plugin SPEC.md §7). These are the controller
# halves of that: nothing a chat writes for itself lands where another chat
# writes, a writer that would delete somebody's turn says so, and the last
# unlocked read-modify-write in project_store got its flock.


class TestSessionKeyedScratch:
    def test_two_chats_keep_separate_live_handoffs(self, tmp_path):
        from session_store import StaleSessionWrite  # noqa: F401  (import check)

        a, _, _, _ = _make_botference(tmp_path=tmp_path)
        b, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert a.session_id != b.session_id

        a._pending_relay_handoffs["claude"] = "handoff for A\n"
        b._pending_relay_handoffs["claude"] = "handoff for B\n"
        a._persist_failed_relay_handoff("claude")
        b._persist_failed_relay_handoff("claude")

        assert a._live_handoff_path("claude") != b._live_handoff_path("claude")
        assert a._live_handoff_path("claude").read_text() == "handoff for A\n"
        assert b._live_handoff_path("claude").read_text() == "handoff for B\n"

    def test_clearing_a_handoff_also_removes_the_legacy_root_copy(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        legacy = c.paths.handoff_live_file("claude")  # what the old build wrote
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_text("pre-upgrade handoff\n", encoding="utf-8")
        c._pending_relay_handoffs["claude"] = "fresh\n"
        c._persist_failed_relay_handoff("claude")
        assert legacy.exists(), "the legacy artifact survives until the relay lands"

        c._clear_live_handoff("claude")
        assert not legacy.exists()
        assert not c._live_handoff_path("claude").exists()

    def test_legacy_file_is_read_as_a_fallback(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        candidates = c.paths.handoff_live_candidates("claude", c.session_id)
        assert candidates[0] == c._live_handoff_path("claude")
        assert candidates[-1] == c.paths.handoff_live_file("claude")

    def test_two_chats_in_one_scope_keep_their_own_plan(self, tmp_path):
        # The clobber the SPEC describes: both chats write the SAME canonical
        # implementation-plan.md. The shared deliverable is last-writer-wins
        # (that is what a shared deliverable means), but neither chat's own
        # copy — the one its /finalize reads back — is lost.
        a, _, _, _ = _make_botference(tmp_path=tmp_path)
        b, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert a._plan_path == b._plan_path

        a._write_planning_file(a._plan_path, "**Thread:** alpha\n\nPlan A\n")
        b._write_planning_file(b._plan_path, "**Thread:** beta\n\nPlan B\n")

        assert "Plan B" in b._plan_path.read_text(encoding="utf-8")
        assert "Plan A" in a._read_planning_file(a._plan_path)
        assert "Plan B" in b._read_planning_file(b._plan_path)
        assert a._current_plan_text().strip().endswith("Plan A")
        assert a._thread_slug() == "alpha"
        assert b._thread_slug() == "beta"

    def test_a_hand_edited_canonical_plan_still_wins(self, tmp_path):
        # The mirror only takes over when the owner sidecar names ANOTHER
        # chat. A human editing the plan this chat wrote is still the plan.
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c._write_planning_file(c._plan_path, "Plan from the bots\n")
        assert c._planning_mirror(c._plan_path).is_file()
        c._plan_path.write_text("Plan the human typed\n", encoding="utf-8")
        assert "Plan the human typed" in c._read_planning_file(c._plan_path)

    def test_a_plan_with_no_owner_sidecar_reads_as_it_always_did(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c._write_planning_file(c._plan_path, "Plan from the bots\n")
        c._planning_owner_file(c._plan_path).unlink()  # written before upgrade
        c._plan_path.write_text("Whatever is on disk\n", encoding="utf-8")
        assert "Whatever is on disk" in c._read_planning_file(c._plan_path)

    def test_mirror_is_scoped_per_project(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        (tmp_path / "projects" / "alpha").mkdir(parents=True)
        inbox_mirror = c._planning_mirror(c._plan_path)
        c.active_project_id = "alpha"
        project_mirror = c._planning_mirror(c._plan_path)
        assert inbox_mirror != project_mirror
        assert project_mirror.parent.name == "alpha"


class TestStaleSessionWriteGuard:
    def _stores(self, tmp_path):
        from session_store import SessionStore
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        return c, c.session_store, SessionStore(c.paths)

    def _bump(self, path):
        stat = path.stat()
        os.utime(path, (stat.st_atime + 2, stat.st_mtime + 2))

    def test_a_stale_writer_is_refused_instead_of_losing_a_turn(self, tmp_path):
        from session_store import StaleSessionWrite
        c, store_a, store_b = self._stores(tmp_path)
        payload = _chat_payload("shared", "", "one")
        store_a.save("shared", payload)

        # B resumes the same chat and answers a turn.
        longer = dict(payload)
        longer["transcript"] = payload["transcript"] + [
            {"speaker": "claude", "text": "an answer nobody would see go"},
        ]
        store_b.save("shared", longer)
        self._bump(c.paths.session_state_file("shared"))

        # A now persists ITS copy, which predates B's turn.
        with pytest.raises(StaleSessionWrite) as excinfo:
            store_a.save("shared", payload)
        assert excinfo.value.ours == 1
        assert excinfo.value.theirs == 2
        on_disk = json.loads(
            c.paths.session_state_file("shared").read_text(encoding="utf-8"))
        assert len(on_disk["transcript"]) == 2, "B's turn survived"

    def test_the_single_writer_case_is_untouched(self, tmp_path):
        c, store_a, _ = self._stores(tmp_path)
        payload = _chat_payload("solo", "", "one")
        for count in range(1, 6):
            payload = dict(payload)
            payload["transcript"] = [
                {"speaker": "user", "text": f"turn {i}"} for i in range(count)
            ]
            store_a.save("solo", payload)  # never raises
        on_disk = json.loads(
            c.paths.session_state_file("solo").read_text(encoding="utf-8"))
        assert len(on_disk["transcript"]) == 5

    def test_an_equal_or_shorter_file_is_not_stale(self, tmp_path):
        # A rename, a /project stamp, or a prune leaves the file no longer
        # ahead of us. Those must not start failing.
        c, store_a, store_b = self._stores(tmp_path)
        payload = _chat_payload("shared", "", "one")
        store_a.save("shared", payload)
        store_b.set_project("shared", "alpha")
        self._bump(c.paths.session_state_file("shared"))
        store_a.save("shared", payload)  # no raise
        on_disk = json.loads(
            c.paths.session_state_file("shared").read_text(encoding="utf-8"))
        assert on_disk["project_id"] == ""

    def test_a_fresh_process_that_loads_first_may_save(self, tmp_path):
        from session_store import SessionStore
        c, store_a, _ = self._stores(tmp_path)
        payload = _chat_payload("shared", "", "one")
        payload["transcript"] = [{"speaker": "user", "text": "one"}]
        store_a.save("shared", payload)

        fresh = SessionStore(c.paths)  # a newly spawned bridge process
        loaded = fresh.load("shared")
        loaded["transcript"] = loaded["transcript"] + [
            {"speaker": "claude", "text": "two"},
        ]
        fresh.save("shared", loaded)  # no raise: it read before it wrote
        on_disk = json.loads(
            c.paths.session_state_file("shared").read_text(encoding="utf-8"))
        assert len(on_disk["transcript"]) == 2

    def test_the_controller_reports_a_refused_save_rather_than_crashing(
        self, tmp_path, caplog,
    ):
        from session_store import SessionStore
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.transcript.add("user", "hello")
        c._persist_session()

        other = SessionStore(c.paths)
        ahead = c._session_payload()
        ahead["transcript"] = ahead["transcript"] + [
            {"speaker": "claude", "text": "another process answered"},
            {"speaker": "user", "text": "and again"},
            {"speaker": "codex", "text": "and again"},
        ]
        other.save(c.session_id, ahead)
        self._bump(c.paths.session_state_file(c.session_id))

        c.transcript.add("user", "second")
        with caplog.at_level(logging.ERROR, logger="botference"):
            c._persist_session()  # must not raise
        assert any("refusing to overwrite session" in r.getMessage()
                   for r in caplog.records)
        on_disk = json.loads(
            c.paths.session_state_file(c.session_id).read_text(encoding="utf-8"))
        assert any(e.get("text") == "another process answered"
                   for e in on_disk["transcript"])
        crash_log = c.paths.session_crash_log
        assert crash_log.is_file()
        assert "StaleSessionWrite" in crash_log.read_text(encoding="utf-8")


class TestProjectStatusLocking:
    def test_set_status_takes_the_portfolio_lock(self, tmp_path, monkeypatch):
        import project_store as ps
        taken: list[str] = []
        real_lock = ps.file_lock

        @contextlib.contextmanager
        def recording_lock(path):
            taken.append(path.name)
            with real_lock(path):
                yield

        monkeypatch.setattr(ps, "file_lock", recording_lock)
        ProjectStore(tmp_path).set_status("alpha", "archived", title="Alpha")
        assert taken == ["portfolio.json"]

    def test_concurrent_status_flips_never_lose_a_row(self, tmp_path):
        # Unlocked, this read-modify-write dropped whichever row landed
        # between another writer's read and its write.
        import threading

        store = ProjectStore(tmp_path)
        (tmp_path / "projects").mkdir(parents=True, exist_ok=True)
        errors: list[BaseException] = []

        def flip(index: int) -> None:
            try:
                store.set_status(f"project-{index}", "archived",
                                 title=f"Project {index}")
            except BaseException as exc:  # pragma: no cover - surfaced below
                errors.append(exc)

        threads = [threading.Thread(target=flip, args=(i,)) for i in range(24)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)

        assert not errors, errors
        data = json.loads(
            (tmp_path / "projects" / "portfolio.json").read_text(encoding="utf-8"))
        ids = {row["id"] for row in data["projects"]}
        assert ids == {f"project-{i}" for i in range(24)}
        assert all(row["status"] == "archived" for row in data["projects"])


# ── projects/<id>/TASKS.md: the project's own standing list ──────────────
#
# Not a chat's checklist (that one lives in the transcript and is re-issued
# whole). This is a file the bots extend, tick and prune across every chat in
# the project, and both tasks panels show it read-only.


class TestProjectTasksParsing:
    def test_a_bot_written_file_parses_down_to_items(self):
        from project_store import ProjectTask, parse_tasks_md
        items = parse_tasks_md(
            "# Tasks\n"
            "\n"
            "Prose the panels ignore, including why an item left the list.\n"
            "- [ ] Pull the dataset\n"
            "* [x] Rebuild the deflator\n"
            "+ [X] Redraw figure 3\n"
            "   - [ ]   Re-run   the   regression   \n"
            "- [ ] Pull the dataset\n"
            "- a plain bullet\n"
            "- [ ]\n"
            "- [] an empty box is an open item\n"
            "| a | table |\n"
        )
        assert items == [
            ProjectTask("Pull the dataset", False),
            ProjectTask("Rebuild the deflator", True),
            ProjectTask("Redraw figure 3", True),
            ProjectTask("Re-run the regression", False),
            ProjectTask("an empty box is an open item", False),
        ]

    def test_junk_in_nothing_out(self):
        from project_store import parse_tasks_md
        for junk in ("", "   ", "not a list at all", "- [ ] \n", "\x00\x01"):
            assert parse_tasks_md(junk) == []

    def test_a_runaway_file_is_bounded(self):
        from project_store import TASKS_MAX_ITEMS, TASKS_MAX_TEXT, parse_tasks_md
        many = "\n".join(f"- [ ] item {i}" for i in range(500))
        assert len(parse_tasks_md(many)) == TASKS_MAX_ITEMS
        long_item = parse_tasks_md("- [ ] " + "x" * 1000)[0]
        assert len(long_item.text) == TASKS_MAX_TEXT
        assert long_item.text.endswith("\u2026")

    def test_reading_the_file_shrugs_at_everything_missing(self, tmp_path):
        from project_store import ProjectTask, read_project_tasks
        assert read_project_tasks(tmp_path / "nope") == []
        project = tmp_path / "alpha"
        project.mkdir()
        assert read_project_tasks(project) == []
        (project / "TASKS.md").write_text(
            "# Tasks\n\n- [x] Fuel it\n- [ ] Light it\n", encoding="utf-8")
        assert read_project_tasks(project) == [
            ProjectTask("Fuel it", True), ProjectTask("Light it", False),
        ]

    def test_an_oversized_file_is_refused_rather_than_parsed(self, tmp_path):
        from project_store import TASKS_MAX_BYTES, read_project_tasks
        project = tmp_path / "alpha"
        project.mkdir()
        (project / "TASKS.md").write_text(
            "- [ ] a\n" + ("x" * (TASKS_MAX_BYTES + 10)), encoding="utf-8")
        assert read_project_tasks(project) == []

    def test_a_directory_where_the_file_should_be_is_not_a_crash(self, tmp_path):
        from project_store import read_project_tasks
        project = tmp_path / "alpha"
        (project / "TASKS.md").mkdir(parents=True)
        assert read_project_tasks(project) == []

    def test_the_store_reads_it_by_project_id(self, tmp_path):
        from project_store import ProjectTask
        (tmp_path / "projects" / "alpha").mkdir(parents=True)
        (tmp_path / "projects" / "alpha" / "TASKS.md").write_text(
            "- [ ] Ship it\n", encoding="utf-8")
        store = ProjectStore(tmp_path)
        assert store.tasks("alpha") == [ProjectTask("Ship it", False)]
        assert store.tasks("no-such-project") == []
        assert store.tasks("") == []


class TestProjectTasksInThePanel:
    def _project(self, tmp_path, project_id="alpha", tasks_md=None):
        root = tmp_path / "projects" / project_id
        root.mkdir(parents=True, exist_ok=True)
        if tasks_md is not None:
            (root / "TASKS.md").write_text(tasks_md, encoding="utf-8")
        return root

    def test_the_snapshot_carries_each_project_s_own_list(self, tmp_path):
        self._project(tmp_path, "alpha", "- [x] Draw it\n- [ ] Test it\n")
        self._project(tmp_path, "beta", "- [ ] Something else\n")
        self._project(tmp_path, "gamma")  # keeps no list at all
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        by_id = {p.project_id: p for p in c.project_panel_snapshot().projects}
        assert [(t.text, t.done) for t in by_id["alpha"].tasks] == [
            ("Draw it", True), ("Test it", False),
        ]
        assert [t.text for t in by_id["beta"].tasks] == ["Something else"]
        assert by_id["gamma"].tasks == ()

    def test_the_bridge_omits_the_key_when_there_is_no_list(self, tmp_path):
        import botference_ink_bridge as bridge_mod
        self._project(tmp_path, "alpha", "- [ ] Ship it\n")
        self._project(tmp_path, "gamma")
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        emitted: list[dict] = []
        bridge = bridge_mod.InkBridge(c.paths)
        original = bridge_mod.emit
        bridge_mod.emit = emitted.append
        try:
            bridge.set_projects(c.project_panel_snapshot())
        finally:
            bridge_mod.emit = original
        rows = {p["id"]: p for p in emitted[0]["projects"]}
        assert rows["alpha"]["tasks"] == [{"text": "Ship it", "done": False}]
        assert "tasks" not in rows["gamma"], (
            "a missing key, not an empty section"
        )


class TestProjectTasksPrompt:
    def test_the_rules_are_extend_tick_prune_and_never_wholesale(self):
        from room_prompts import project_tasks_note
        note = project_tasks_note("Alpha", "projects/alpha/TASKS.md")
        assert "projects/alpha/TASKS.md" in note
        assert "Alpha" in note
        for word in ("EXTEND", "TICK", "PRUNE"):
            assert word in note
        assert "NEVER rewrite the file wholesale" in note

    def test_an_inbox_chat_is_told_nothing_about_a_project_list(self, tmp_path):
        (tmp_path / "projects" / "alpha").mkdir(parents=True)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        assert c._project_tasks_note() == ""
        assert "TASKS.md" not in c._build_initial_prompt("claude")

    def test_a_project_chat_is_told_where_the_list_lives(self, tmp_path):
        (tmp_path / "projects" / "alpha").mkdir(parents=True)
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        c.active_project_id = "alpha"
        note = c._project_tasks_note()
        assert "projects/alpha/TASKS.md" in note
        assert "--- Project task list ---" in c._build_initial_prompt("claude")


@pytest.mark.asyncio
class TestProjectContentsAndUnfiling:
    """/project contents, /project unfile — reading a project, and the safe
    way a chat gets out of one."""

    def _project(self, tmp_path, pid="alpha"):
        root = tmp_path / "projects" / pid
        root.mkdir(parents=True)
        return root

    async def test_contents_lists_the_chats_and_the_folder(self, tmp_path):
        root = self._project(tmp_path)
        (root / "PROJECT.md").write_text("# Alpha\n", encoding="utf-8")
        (root / "figures").mkdir()
        (root / "figures" / "fig1.png").write_bytes(b"x" * 2048)
        (root / "figures" / "raw").mkdir()
        (root / ".hidden").write_text("no", encoding="utf-8")
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("s1", {
            "session_id": "s1", "project_id": "alpha", "title": "Chat one",
            "updated_at": "2026-08-20T00:00:00Z",
            "transcript": [{"speaker": "user", "text": "hi"}],
        })
        await c._handle_project_cmd("contents alpha", ui)
        text = ui.room_entries[-1][1]
        assert "projects/alpha/" in text
        assert "Chat one" in text
        assert "PROJECT.md" in text
        assert "2.0 KB" in text
        assert "figures/" in text
        assert "raw/…" in text, "a folder it did not walk into says so"
        assert ".hidden" not in text

    async def test_contents_of_an_unknown_project_says_so(self, tmp_path):
        self._project(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c._handle_project_cmd("contents nope", ui)
        assert "No project matched" in ui.room_entries[-1][1]

    async def test_contents_shows_the_github_repo_when_there_is_one(self, tmp_path):
        self._project(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.project_store.set_github("alpha", "https://github.com/me/alpha")
        await c._handle_project_cmd("contents alpha", ui)
        assert "https://github.com/me/alpha" in ui.room_entries[-1][1]

    async def test_unfile_puts_this_chat_in_inbox_without_deleting_it(self, tmp_path):
        self._project(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.transcript.add("user", "something")
        await c._handle_project_cmd("assign alpha", ui)
        assert c.session_project_id == "alpha"
        await c._handle_project_cmd("unfile", ui)
        assert c.session_project_id == ""
        assert c.active_project_id == ""
        assert "nothing was deleted" in ui.room_entries[-1][1]
        # the chat itself is still there
        assert c.session_store.load(c.session_id).get("transcript")

    async def test_unfile_by_id_rewrites_the_payload_not_just_the_index(self, tmp_path):
        self._project(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c.session_store.save("other-chat", {
            "session_id": "other-chat", "project_id": "alpha", "title": "Elsewhere",
            "updated_at": "2026-08-20T00:00:00Z",
            "transcript": [{"speaker": "user", "text": "hi"}],
        })
        c.project_store.associate_session("alpha", "other-chat")
        await c._handle_project_cmd("unfile other-chat", ui)
        # the payload wins over the index everywhere membership is resolved, so
        # BOTH have to have let go or the next sweep files it straight back
        assert c.session_store.load("other-chat").get("project_id") == ""
        assert c.project_store.session_index_map().get("other-chat") is None
        row = next(p for p in c.project_panel_snapshot().projects
                   if p.project_id == "alpha")
        assert [s.session_id for s in row.sessions] == []

    async def test_unfile_of_an_ambiguous_prefix_refuses(self, tmp_path):
        self._project(tmp_path)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        for sid in ("dupe-a", "dupe-b"):
            c.session_store.save(sid, {
                "session_id": sid, "project_id": "alpha", "title": sid,
                "updated_at": "2026-08-20T00:00:00Z",
                "transcript": [{"speaker": "user", "text": "hi"}],
            })
        await c._handle_project_cmd("unfile dupe-", ui)
        assert "ambiguous" in ui.room_entries[-1][1]


def _outcome(**kw):
    """A project_github.PublishOutcome, built without importing it everywhere."""
    from project_github import PublishOutcome
    return PublishOutcome(**kw)


def _ready():
    return _outcome(ok=True, step="ready")


@pytest.mark.asyncio
class TestProjectGithubCommand:
    """/project github — confirm-gated, and gh is never actually run here."""

    def _project(self, tmp_path, pid="alpha"):
        (tmp_path / "projects" / pid).mkdir(parents=True)

    async def test_it_asks_before_it_creates_and_remembers_the_url(
        self, tmp_path, monkeypatch,
    ):
        import botference as bf
        self._project(tmp_path)
        asked = []
        monkeypatch.setattr(bf, "preflight", lambda **kw: _ready())
        calls = []

        def fake_publish(root, name, **kw):
            calls.append((Path(root).name, name))
            return _outcome(ok=True, url="https://github.com/me/alpha",
                            action="created")

        monkeypatch.setattr(bf, "publish_project", fake_publish)
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(0)          # "Create alpha (private)"
        await c._handle_project_cmd("github alpha", ui)
        assert calls == [("alpha", "Alpha")], "the repo name defaults to the title"
        assert ui.choice_requests, "it asked first"
        assert "NEW PRIVATE GitHub repo" in ui.choice_requests[-1][0]
        assert "https://github.com/me/alpha" in ui.room_entries[-1][1]
        assert c.project_store.get("alpha").github == "https://github.com/me/alpha"

    async def test_cancelling_creates_nothing(self, tmp_path, monkeypatch):
        import botference as bf
        self._project(tmp_path)
        monkeypatch.setattr(bf, "preflight", lambda **kw: _ready())
        called = []
        monkeypatch.setattr(bf, "publish_project",
                            lambda *a, **k: called.append(1) or _outcome(ok=True))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(1)          # Cancel
        await c._handle_project_cmd("github alpha", ui)
        assert called == []
        assert "Not published" in ui.room_entries[-1][1]

    async def test_a_missing_gh_is_reported_before_anything_is_asked(
        self, tmp_path, monkeypatch,
    ):
        import botference as bf
        self._project(tmp_path)
        monkeypatch.setattr(bf, "preflight", lambda **kw: _outcome(
            ok=False, step="gh-missing",
            error="The GitHub CLI (gh) is not installed. Install it (brew install gh)"
                  " and run `gh auth login`."))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c._handle_project_cmd("github alpha", ui)
        assert ui.choice_requests == [], "nothing to confirm — it cannot work"
        assert "gh auth login" in ui.room_entries[-1][1]

    async def test_a_ui_that_cannot_ask_is_refused_rather_than_guessed_at(
        self, tmp_path, monkeypatch,
    ):
        import botference as bf
        self._project(tmp_path)
        monkeypatch.setattr(bf, "preflight", lambda **kw: _ready())
        called = []
        monkeypatch.setattr(bf, "publish_project",
                            lambda *a, **k: called.append(1) or _outcome(ok=True))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        object.__setattr__(ui, "request_choice", None)
        await c._handle_project_cmd("github alpha", ui)
        assert called == []
        assert "cannot ask for" in ui.room_entries[-1][1]

    async def test_a_named_repo_overrides_the_default(self, tmp_path, monkeypatch):
        import botference as bf
        self._project(tmp_path)
        monkeypatch.setattr(bf, "preflight", lambda **kw: _ready())
        names = []
        monkeypatch.setattr(bf, "publish_project", lambda root, name, **k: (
            names.append(name) or _outcome(ok=True, url="u", action="created")))
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        ui.choice_responses.append(0)
        await c._handle_project_cmd("github alpha adriana-draft-two", ui)
        assert names == ["adriana-draft-two"]


class TestWriteRootRestoreOutsideProject:
    """A write root the environment names survives a session restore even
    when it lies outside the project root — the browser plugin's blog/book
    bridge case (2026-10-01: the book was dropped on every bridge restart)."""

    def test_env_write_root_outside_project_survives_restore(self, tmp_path, monkeypatch):
        book = tmp_path / "SomeBook"
        book.mkdir()
        ws = tmp_path / "ws"
        ws.mkdir()
        monkeypatch.setenv("BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS", str(book))
        c1, _, _, _ = _make_botference(tmp_path=ws)
        assert c1._plan_write_roots() == [book.resolve()]
        payload = c1._session_payload()
        assert payload["base_plan_write_roots"] == [str(book.resolve())]

        c2, _, _, _ = _make_botference(tmp_path=ws)
        c2._restore_from_payload(payload)
        assert c2._plan_write_roots() == [book.resolve()], \
            "the book must still be writable after a restore"

    def test_saved_roots_still_restore_without_env(self, tmp_path, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS", raising=False)
        ws = tmp_path / "ws"
        ws.mkdir()
        c1, _, _, _ = _make_botference(tmp_path=ws)
        payload = c1._session_payload()
        c2, _, _, _ = _make_botference(tmp_path=ws)
        c2._restore_from_payload(payload)
        assert c2._plan_write_roots() == c1._plan_write_roots()


# ── who answers first on an @all turn (the plugin's per-turn `first`) ──


@pytest.mark.asyncio
class TestFirstToReply:
    async def _order(self, tmp_path, **kw):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@all hello", ui, **kw)
        bots = [e.speaker for e in c.transcript.entries if e.speaker in ("claude", "codex")]
        return bots[:2]

    async def test_default_is_claude_then_codex(self, tmp_path):
        assert await self._order(tmp_path) == ["claude", "codex"]

    async def test_first_codex_reverses_an_all_turn(self, tmp_path):
        assert await self._order(tmp_path, first="codex") == ["codex", "claude"]

    async def test_first_claude_is_the_usual_order(self, tmp_path):
        assert await self._order(tmp_path, first="claude") == ["claude", "codex"]

    async def test_first_does_not_summon_a_bot_that_was_not_tagged(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        await c.handle_input("@claude hello", ui, first="codex")
        bots = [e.speaker for e in c.transcript.entries if e.speaker in ("claude", "codex")]
        assert bots[:1] == ["claude"] and "codex" not in bots[:1]


# ── hardening: the room's mode, writer votes and per-chat relay state ──


class CancelOnResumeAdapter(MockAdapter):
    """Resume is interrupted (task cancellation) — what Esc does mid-turn."""

    def __init__(self, responses=None, cancel_after: int = 0):
        super().__init__(responses)
        self._cancel_after = cancel_after

    async def resume(self, message: str) -> AdapterResponse:
        self.resume_calls.append(message)
        if len(self.resume_calls) > self._cancel_after:
            raise asyncio.CancelledError()
        return self._next()


@pytest.mark.asyncio
class TestRoomModeAlwaysReturnsToPublic:
    async def test_interrupt_during_review_round_leaves_room_public(self, tmp_path):
        c, claude, _, ui = _make_botference(
            claude_responses=[_ok("claude init"), _ok("# Draft Plan v1")],
            tmp_path=tmp_path,
        )
        c.codex = CancelOnResumeAdapter([_ok("codex init")])
        c.lead = "@claude"
        with pytest.raises(asyncio.CancelledError):
            await c.handle_input("/draft 1", ui)
        assert RoomMode.REVIEW in ui.modes, "the review round did start"
        assert c.mode == RoomMode.PUBLIC
        assert ui.modes[-1] == RoomMode.PUBLIC

    async def test_interrupt_during_drafting_leaves_room_public(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("claude init")], tmp_path=tmp_path,
        )
        c.claude = CancelOnResumeAdapter([_ok("claude init")])
        c.lead = "@claude"
        with pytest.raises(asyncio.CancelledError):
            await c.handle_input("/draft 0", ui)
        assert c.mode == RoomMode.PUBLIC
        assert ui.modes == [RoomMode.DRAFT, RoomMode.PUBLIC]

    async def test_interrupt_during_finalize_leaves_room_public(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        (tmp_path / "work" / "implementation-plan.md").write_text("# Plan\n")
        c.claude = CancelOnResumeAdapter([_ok("claude init")])
        c.lead = "@claude"
        with pytest.raises(asyncio.CancelledError):
            await c.handle_input("/finalize", ui)
        assert c.mode == RoomMode.PUBLIC
        assert ui.modes[-1] == RoomMode.PUBLIC

    async def test_a_normal_draft_sets_public_once_not_twice(self, tmp_path):
        c, _, _, ui = _make_botference(
            claude_responses=[_ok("claude init"), _ok("# Draft Plan v1")],
            tmp_path=tmp_path,
        )
        c.lead = "@claude"
        await c.handle_input("/draft 0", ui)
        assert ui.modes == [RoomMode.DRAFT, RoomMode.PUBLIC]


class TestRoomModeLists:
    def test_handoff_modes_are_the_room_modes_plus_legacy_caucus(self):
        from handoff import VALID_ROOM_MODES
        from ui_types import ROOM_MODES
        assert VALID_ROOM_MODES == {m.value for m in ROOM_MODES} | {"caucus"}

    def test_set_mode_refuses_an_unknown_mode(self):
        c, _, _, ui = _make_botference()
        with pytest.raises(ValueError):
            c._set_mode(ui, "caucus")
        assert c.mode == RoomMode.PUBLIC
        assert ui.modes == []


class TestWriterVotesAreSpent:
    def _vote(self, c, ui, model, writer):
        c._record_writer_vote(
            model, RoomFooter(status="continuing", next="@user", summary="", writer=writer), ui,
        )

    def test_consensus_clears_votes_so_lead_auto_starts_fresh(self):
        c, _, _, ui = _make_botference()
        self._vote(c, ui, "claude", "@codex")
        self._vote(c, ui, "codex", "@codex")
        assert c.lead == "@codex"
        assert c._ff_writer_votes == {}
        c._set_lead("auto", ui)
        # one bot repeating itself is not a consensus any more
        self._vote(c, ui, "claude", "@codex")
        assert c.lead == "auto"
        self._vote(c, ui, "codex", "@codex")
        assert c.lead == "@codex"

    def test_lead_command_discards_votes(self):
        c, _, _, ui = _make_botference()
        self._vote(c, ui, "claude", "@claude")
        c._set_lead("@codex", ui)
        assert c._ff_writer_votes == {}
        c._set_lead("auto", ui)
        self._vote(c, ui, "codex", "@claude")
        assert c.lead == "auto", "the vote from before /lead does not count"


class TestNewChatForgetsRelayProvenance:
    def test_new_chat_clears_last_relay(self, tmp_path):
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        c._last_relay = {"claude": {"at": "2026-11-01T00:00:00Z", "tier": "self"}}
        c._start_new_chat("", ui)
        assert c._last_relay == {}
        assert c.status_snapshot().claude_last_relay_at is None


class TestNewChatStartsClean:
    """Per-chat state lives in one list (_fresh_chat_state); /new and a
    resume apply all of it, so nothing of chat A reaches chat B."""

    def test_every_field_is_per_chat_or_named_as_surviving(self, tmp_path):
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        per_chat = set(c._fresh_chat_state())
        unclassified = set(vars(c)) - per_chat - Botference._NOT_PER_CHAT_FIELDS
        assert not unclassified, (
            "new controller fields must be added to _fresh_chat_state (reset "
            "on a new chat) or _NOT_PER_CHAT_FIELDS (deliberately kept): "
            f"{sorted(unclassified)}")
        assert not per_chat & Botference._NOT_PER_CHAT_FIELDS

    def test_attachment_grants_build_and_verify_do_not_carry_over(self, tmp_path):
        from botference import BuildThread
        c, _, _, ui = _make_botference(tmp_path=tmp_path)
        extra = tmp_path / "granted"
        extra.mkdir()
        c._attachments = [{"kind": "paper", "id": "p1", "title": "A paper",
                           "path": str(tmp_path / "a.pdf")}]
        c._lasso_offer = [{"title": "offer"}]
        c.verify_enabled = False
        c._granted_plan_write_roots = [extra.resolve()]
        c._apply_planner_write_config()
        c._pending_write_reminders = {"claude"}
        c._build = BuildThread(hours=1.0, stage="building")
        c._auto_relay_modes = {"claude": "spent"}

        c._start_new_chat("", ui)

        assert c._attachments == []
        assert c._lasso_offer == []
        assert c.verify_enabled is True
        assert c._granted_plan_write_roots == []
        assert str(extra.resolve()) not in [str(d) for d in c.claude.add_dirs]
        assert c._pending_write_reminders == set()
        assert c._build is None
        assert c._auto_relay_modes == {}
        assert "attachments" not in c._session_payload()

    def test_resume_does_not_inherit_the_open_chats_build(self, tmp_path):
        from botference import BuildThread
        c, _, _, _ = _make_botference(tmp_path=tmp_path)
        payload = c._session_payload()
        c._build = BuildThread(hours=1.0, stage="building")
        c._pending_write_reminders = {"codex"}
        c._restore_from_payload(payload)
        assert c._build is None
        assert c._pending_write_reminders == set()


@pytest.mark.asyncio
class TestBuildEndsOnEveryExit:
    async def test_esc_during_a_build_clears_the_build(self, tmp_path):
        claude = [_bf("Starting.", nxt="@codex", build="building")]
        c, ui = _build_room(tmp_path, claude, [_ok("x")], test_cmd="true")
        seen = {}

        async def esc(*a, **k):
            seen["build"] = c._build
            raise asyncio.CancelledError

        c._run_build_thread = esc  # type: ignore[method-assign]
        with pytest.raises(asyncio.CancelledError):
            await c.handle_input("@claude build the thing", ui)
        assert seen["build"] is not None  # it really was in a build
        assert c._build is None  # a later /relay must not say "build thread"
