"""Tests for room_prompts.py — prompt templates for botference mode."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "core"))

from room_prompts import (
    FREE_FORM_FOOTER_SCHEMA,
    EXPLICIT_STATE_RULE,
    PROPORTIONATE_TESTS_RULE,
    ROOM_ROLE_SUFFIX,
    free_form_protocol,
    project_skill_context,
    room_preamble,
    web_access_note,
)


# -- FREE_FORM_FOOTER_SCHEMA --------------------------------------------------


class TestFreeFormFooterSchema:
    def test_contains_all_statuses(self):
        for status in ("continuing", "converged", "blocked"):
            assert status in FREE_FORM_FOOTER_SCHEMA

    def test_contains_handoff_targets(self):
        for target in ("@claude", "@codex", "@user"):
            assert target in FREE_FORM_FOOTER_SCHEMA

    def test_contains_summary_field(self):
        assert "summary" in FREE_FORM_FOOTER_SCHEMA


class TestFreeFormProtocol:
    def test_includes_footer_schema(self):
        result = free_form_protocol("Claude", "Codex")
        assert FREE_FORM_FOOTER_SCHEMA in result


class TestBuildRules:
    def test_protocol_states_the_backstops_once_and_the_goal_check(self):
        from room_prompts import thread_limits_rule
        limits = thread_limits_rule(bot_turns=40, hours=8.0, rounds=4,
                                    agents=24, at_once=6)
        text = free_form_protocol("Claude", "Codex", limits)
        assert text.count("40 bot turns or 8 hours") == 1
        assert "budget" not in text.lower()
        assert "check it against what the user asked for" in text
        assert "no assigned reviewer" in text.lower()

    def test_protocol_carries_tags_and_test_rule(self):
        text = free_form_protocol("Claude", "Codex")
        assert "summon: [ui]" in text and "summon: [logic]" in text
        assert PROPORTIONATE_TESTS_RULE in text
        assert EXPLICIT_STATE_RULE in text


# -- room_preamble ----------------------------------------------------------


class TestRoomPreamble:
    def test_includes_model_name(self):
        result = room_preamble("Claude", "Codex")
        assert "You are Claude" in result

    def test_includes_other_name(self):
        result = room_preamble("Claude", "Codex")
        assert "Codex" in result

    def test_includes_role_context(self):
        result = room_preamble("Claude", "Codex")
        assert "planning room" in result
        assert "implementation plan" in result
        assert "Botference work directory" in result

    def test_does_not_tell_bots_to_ask_inside_the_project(self):
        result = room_preamble("Claude", "Codex", "work, .")
        assert "any file in this project" in result
        assert "Do not ask for permission" in result
        assert "git" in result
        assert "do not modify project source files" not in result
        assert "Respond with only this exact tag" not in result

    def test_symmetric(self):
        a = room_preamble("Claude", "Codex")
        b = room_preamble("Codex", "Claude")
        assert "You are Claude" in a
        assert "You are Codex" in b


class TestProjectSkillContext:
    def test_lists_codex_native_project_skills_first(self, tmp_path):
        skill_dir = tmp_path / ".agents" / "skills" / "grill-me"
        skill_dir.mkdir(parents=True)
        skill_path = skill_dir / "SKILL.md"
        skill_path.write_text(
            "---\n"
            "name: grill-me\n"
            "description: Stress-test a plan with questions.\n"
            "---\n\n"
            "Ask hard questions.\n",
            encoding="utf-8",
        )

        result = project_skill_context("codex", [tmp_path])

        assert "--- Project Skills ---" in result
        assert "grill-me: Stress-test a plan with questions." in result
        assert str(skill_path.resolve()) in result

    def test_deduplicates_matching_claude_and_codex_skills(self, tmp_path):
        for base in (".agents", ".claude"):
            skill_dir = tmp_path / base / "skills" / "grill-me"
            skill_dir.mkdir(parents=True)
            (skill_dir / "SKILL.md").write_text(
                "---\n"
                "name: grill-me\n"
                "description: Stress-test a plan.\n"
                "---\n",
                encoding="utf-8",
            )

        result = project_skill_context("claude", [tmp_path])

        assert result.count("- grill-me:") == 1
        assert str(
            (tmp_path / ".claude" / "skills" / "grill-me" / "SKILL.md").resolve()
        ) in result


# -- web_access_note ----------------------------------------------------------


class TestWebAccessNote:
    def test_claude_gets_curl_fallback_guidance(self):
        result = web_access_note("claude")
        assert "WebFetch" in result
        assert "403" in result
        assert "curl -sL" in result
        assert "botference/1.0" in result
        assert "WebSearch" in result

    def test_model_name_is_case_insensitive(self):
        assert web_access_note("Claude") == web_access_note("claude")

    def test_codex_gets_no_note(self):
        assert web_access_note("codex") == ""

    def test_only_allowlist_mode_tells_claude_to_ask_for_a_host(self, monkeypatch):
        monkeypatch.delenv("BOTFERENCE_PLAN_ALLOW_NETWORK", raising=False)
        monkeypatch.delenv("BOTFERENCE_PLAN_NETWORK", raising=False)
        assert "/allow-host" not in web_access_note("claude")
        monkeypatch.setenv("BOTFERENCE_PLAN_NETWORK", "allowlist")
        assert "/allow-host" in web_access_note("claude")


# -- ROOM_ROLE_SUFFIX -------------------------------------------------------


class TestRoomRoleSuffix:
    def test_contains_instruction(self):
        assert "planning room role" in ROOM_ROLE_SUFFIX

    def test_starts_with_newline(self):
        assert ROOM_ROLE_SUFFIX.startswith("\n")


# -- video_watch_note -------------------------------------------------------


class TestVideoWatchNote:
    def test_tells_the_bots_the_line_to_write(self):
        from room_prompts import video_watch_note
        note = video_watch_note()
        assert "cannot watch video" in note
        assert "watch: <youtube url>" in note
        assert "ask gemini: <question>" in note
        assert "witness" in note
        assert "/watch" in note

    def test_states_the_budget_and_the_depth_limit(self):
        from room_prompts import video_watch_note
        note = video_watch_note()
        assert "two questions to Gemini per user turn" in note
        assert "not acted on" in note   # the wake-up is the end of the chain


class TestWritingStyle:
    def test_room_preamble_carries_house_style(self):
        from room_prompts import WRITING_STYLE_RULE, claude_style_contract
        assert "ASD-STE100" in WRITING_STYLE_RULE
        assert WRITING_STYLE_RULE in room_preamble("Claude", "Codex")
        assert WRITING_STYLE_RULE in claude_style_contract()


class TestCommitRouting:
    def test_commits_are_routed_to_claude(self):
        from room_prompts import write_scope_rule
        text = write_scope_rule()
        assert "commit is Claude's job" in text


class TestSharedTaskList:
    """One task list per conversation: the prompt, the fold, the marker."""

    def test_the_note_names_one_shared_list_the_panel_and_the_marker(self):
        from room_prompts import TASKS_SHOW_MARKER, recommendations_note
        note = recommendations_note()
        assert TASKS_SHOW_MARKER == "<!-- tasks:show -->"
        assert "ONE shared task list" in note
        assert "tasks panel" in note
        assert "never keep a list of your own" in note
        assert "COMPLETE shared list once" in note       # when tasks change
        assert "chip" in note                             # the chat moves it
        assert "MOST REPLIES HAVE NO TASK LIST" in note   # today's wording survives
        # asked for: the complete list, with the one greppable marker before it
        assert "asks to see the list" in note
        assert f"`{TASKS_SHOW_MARKER}`" in note
        assert "Never write that line otherwise" in note

    def test_two_bots_lists_fold_into_one(self):
        from types import SimpleNamespace as E
        from room_prompts import shared_task_list
        entries = [
            E(speaker="user", text="what now?"),
            E(speaker="claude", text="- [ ] Pull the dataset\n- [ ] Rebuild the deflator"),
            E(speaker="codex", text="- [x] pull the dataset.\n- [ ] Redraw figure 3"),
            # codex's later, complete list omits claude's item: not codex's to drop
            E(speaker="codex", text="- [ ] Redraw figure 3\n- [ ] Re-run the regression"),
            # a stale [ ] never re-opens finished work
            E(speaker="claude", text="- [ ] Pull the dataset\n- [ ] Rebuild the deflator"),
        ]
        got = [(i["text"], i["done"]) for i in shared_task_list(entries)]
        assert got == [
            ("Pull the dataset", True), ("Rebuild the deflator", False),
            ("Redraw figure 3", False), ("Re-run the regression", False),
        ]

    def test_an_item_is_dropped_only_by_the_bot_that_added_it(self):
        from types import SimpleNamespace as E
        from room_prompts import shared_task_list
        entries = [
            E(speaker="claude", text="- [ ] A\n- [ ] B"),
            E(speaker="codex", text="- [ ] C"),
            E(speaker="claude", text="- [ ] A"),     # B was claude's: gone
        ]
        assert [i["text"] for i in shared_task_list(entries)] == ["A", "C"]

    def test_the_owners_tick_note_counts(self):
        from types import SimpleNamespace as E
        from room_prompts import shared_task_list
        entries = [
            E(speaker="claude", text="- [ ] Book the MRI"),
            E(speaker="system", text="[User ticked: Book the MRI]"),
            E(speaker="codex", text="- [ ] Book the MRI"),
        ]
        assert shared_task_list(entries)[0]["done"] is True

    def test_every_turn_carries_the_current_list(self):
        from botference import Transcript
        t = Transcript()
        t.add("claude", "Plan:\n- [ ] Pull the dataset")
        t.add("codex", "Also:\n- [ ] Redraw figure 3")
        # claude has seen nothing of codex yet; codex has seen claude's
        t.mark_seen("codex")
        t.add("user", "show me the list")
        ctx = t.context_since("codex", "show me the list")
        assert "[Current shared task list" in ctx
        assert "- [ ] Pull the dataset" in ctx and "- [ ] Redraw figure 3" in ctx
        # no list in the room: no block
        assert "[Current shared task list" not in Transcript().context_since("claude", "hi")
        assert "- [ ] Pull the dataset" in t.context_after(-1)
