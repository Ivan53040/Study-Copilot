"""Links that spell out a path keep working when notes or folders move.

The app looks a ``[[Sub/Note]]`` link up from the vault root first and then next
to the note it is written in, so both spellings have to follow a move.
"""

from __future__ import annotations

import pytest

from app.vault.service import create_folder, move_item, rename_note, write_note


@pytest.fixture
def course(settings):
    write_note("Course/Sub/Topic.md", "# Topic\n", settings)
    write_note("Course/Sub/Other.md", "Next to it: [[Topic]], from above: [[../Index]]\n", settings)
    write_note(
        "Course/Index.md",
        "[[Sub/Topic]] ![[sub/Topic.md#Part|t]] [[./Sub/Other]] [[Course/Sub/Topic]] [[Topic]]\n"
        "| [[Sub/Topic\\|in a table]] |\n",
        settings,
    )
    return settings


def _text(settings, rel: str) -> str:
    return (settings.vault.root / rel).read_text(encoding="utf-8")


def test_links_relative_to_their_note_follow_a_folder_rename(course):
    result = rename_note("Course/Sub", "Course/New", course)

    assert result["links_updated"] == 1
    assert _text(course, "Course/Index.md") == (
        "[[New/Topic]] ![[New/Topic.md#Part|t]] [[./New/Other]] [[Course/New/Topic]] [[Topic]]\n"
        "| [[New/Topic\\|in a table]] |\n"
    )


def test_links_relative_to_their_note_follow_a_note_rename(course):
    rename_note("Course/Sub/Topic.md", "Course/Sub/Theme.md", course)

    assert _text(course, "Course/Index.md") == (
        "[[Sub/Theme]] ![[Sub/Theme.md#Part|t]] [[./Sub/Other]] [[Course/Sub/Theme]] [[Theme]]\n"
        "| [[Sub/Theme\\|in a table]] |\n"
    )


def test_a_target_that_leaves_the_folder_gets_its_full_path(course):
    create_folder("Archive", course)
    move_item("Course/Sub", "Archive", course)

    assert _text(course, "Course/Index.md").startswith(
        "[[Archive/Sub/Topic]] ![[Archive/Sub/Topic.md#Part|t]] [[Archive/Sub/Other]] [[Archive/Sub/Topic]] [[Topic]]"
    )
    # Written with "../", so it stays that way.
    assert "[[../../Course/Index]]" in _text(course, "Archive/Sub/Other.md")


def test_a_note_that_moves_keeps_its_own_links(course):
    create_folder("Archive", course)
    move_item("Course/Index.md", "Archive", course)

    assert _text(course, "Archive/Index.md").startswith(
        "[[Course/Sub/Topic]] ![[Course/sub/Topic.md#Part|t]] [[Course/Sub/Other]] [[Course/Sub/Topic]] [[Topic]]"
    )
    assert "[[../../Archive/Index]]" in _text(course, "Course/Sub/Other.md")


def test_moving_both_ends_leaves_relative_links_alone(course):
    result = rename_note("Course", "Course 2", course)

    assert result["links_updated"] == 1  # only the link from the vault root
    assert _text(course, "Course 2/Index.md") == (
        "[[Sub/Topic]] ![[sub/Topic.md#Part|t]] [[./Sub/Other]] [[Course 2/Sub/Topic]] [[Topic]]\n"
        "| [[Sub/Topic\\|in a table]] |\n"
    )
    assert _text(course, "Course 2/Sub/Other.md") == "Next to it: [[Topic]], from above: [[../Index]]\n"


def test_the_vault_root_wins_over_the_folder_of_the_note(course):
    # The link opens Sub/Topic.md at the root, not the one next to the note.
    write_note("Sub/Topic.md", "# At the root\n", course)
    rename_note("Course/Sub", "Course/New", course)
    assert _text(course, "Course/Index.md").startswith("[[Sub/Topic]] ")

    rename_note("Sub", "Top", course)
    assert _text(course, "Course/Index.md").startswith("[[Top/Topic]] ")


def test_files_that_share_a_name_are_told_apart(course):
    root = course.vault.root
    create_folder("Archive", course)
    write_note("Course/Sub/Topic.txt", "plain\n", course)
    (root / "Course" / "Sub" / "slides.pdf").write_bytes(b"pdf")
    write_note("Links.md", "[[Course/Sub/Topic]] [[Course/Sub/Topic.txt]] [[Course/Sub/slides.pdf]]\n", course)

    move_item("Course/Sub/Topic.txt", "Archive", course)
    move_item("Course/Sub/slides.pdf", "Archive", course)

    assert _text(course, "Links.md") == "[[Course/Sub/Topic]] [[Archive/Topic.txt]] [[Archive/slides.pdf]]\n"
