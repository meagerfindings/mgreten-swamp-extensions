"""Verified Bible linker contracts, using synthetic chapter text only."""
from pathlib import Path
import tempfile
import unittest

from bible_verse_linker import BibleVerseLinker


class VerifiedBibleLinkerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.linker = BibleVerseLinker(str(self.root))
        self.chapter("John", 3, "###### 16\nSIXTEEN\n\n###### 17\nSEVENTEEN\n\n## Next section\nDo not quote this heading.\n\n###### 18\nEIGHTEEN\n")
        self.chapter("1 Corinthians", 13, "###### 3\nTHREE\n\n###### 4\nFOUR\n")
        self.chapter("Jude", 1, "###### 3\nJUDE THREE\n")
        self.chapter("Song of Solomon", 2, "###### 1\nSONG ONE\n")

    def chapter(self, book, chapter, text):
        path = self.root / "Books/The Bible (ESV)" / book / f"{book} {chapter}.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"# {book} {chapter}\n\n{text}", encoding="utf-8")
        return path

    def test_link_preview_preserves_labels_punctuation_and_is_idempotent(self):
        source = "**(Jn 3,16–18)**, 1Cor 13:3-4; Jude 3 and Song of Solomon 2:1."
        expected = (
            "**([[John 3#16|Jn 3,16–18]])**, "
            "[[1 Corinthians 13#3|1Cor 13:3-4]]; "
            "[[Jude 1#3|Jude 3]] and [[Song of Solomon 2#1|Song of Solomon 2:1]]."
        )
        result = self.linker.link_verified_text(source)
        self.assertEqual(result, {"text": expected, "linkedCount": 4, "errors": []})
        self.assertEqual(self.linker.link_verified_text(expected), {
            "text": expected, "linkedCount": 0, "errors": [],
        })

    def test_existing_links_code_and_metadata_are_not_rewritten(self):
        protected = (
            '---\nreference: "John 3:16"\n---\n'
            '[[John 3#16|John 3:16]] ![[John 3#17]]\n'
            '[John 3:16](https://example.test/John3:16)\n'
            '[John 3:16][ref]\n`John 3:16`\n'
            '```md\nJohn 3:16\n```\n~~~\nJohn 3:16\n~~~\n'
            '<!-- John 3:16 --> <a title="John 3:16">label</a>\n'
        )
        result = self.linker.link_verified_text(protected + "john 3:17")
        self.assertEqual(result["text"], protected + "[[John 3#17|john 3:17]]")
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["linkedCount"], 1)

    def test_passage_uses_actual_numbers_and_excludes_section_headings(self):
        passage = self.linker.read_passage("John 3:16–18")
        self.assertEqual(passage["verses"], [
            {"number": 16, "text": "SIXTEEN"},
            {"number": 17, "text": "SEVENTEEN"},
            {"number": 18, "text": "EIGHTEEN"},
        ])
        self.assertEqual(passage["markdown"],
                         "[[John 3#16|John 3:16-18]]\n\n> SIXTEEN\n\n> SEVENTEEN\n\n> EIGHTEEN")
        self.assertEqual(self.linker.read_passage("Jude 3")["file"],
                         "Books/The Bible (ESV)/Jude/Jude 1.md")

    def test_configured_bible_location_does_not_require_the_default_folder(self):
        custom = self.root / "Scriptures"
        (self.root / "Books/The Bible (ESV)").rename(custom)
        configured = BibleVerseLinker(str(self.root), str(custom))
        passage = configured.read_passage("John 3:17")
        self.assertEqual(passage["file"], "Scriptures/John/John 3.md")
        self.assertEqual(passage["verses"], [{"number": 17, "text": "SEVENTEEN"}])
        self.assertEqual(configured.link_verified_text("John 3:18")["text"],
                         "[[John 3#18|John 3:18]]")

    def test_invalid_missing_and_cross_chapter_references_stay_unchanged(self):
        for reference in ["John 3:18-16", "John 3:0", "John 3:19", "John 4:1",
                          "John 3:16-4:2", "John 3:16,18", "John 3:16:2"]:
            with self.subTest(reference=reference):
                with self.assertRaises((ValueError, OSError)):
                    self.linker.read_passage(reference)
                preview = self.linker.link_verified_text(reference)
                self.assertEqual(preview["text"], reference)
                self.assertTrue(preview["errors"])
        self.chapter("John", 3, "###### 16\nSIXTEEN\n\n###### 18\nEIGHTEEN\n")
        with self.assertRaisesRegex(ValueError, "Verse 17 not found"):
            self.linker.read_passage("John 3:16-18")

    def test_symlink_outside_vault_is_rejected_and_source_is_unchanged(self):
        path = self.chapter("John", 3, "###### 16\nSIXTEEN\n")
        before = path.read_bytes()
        self.linker.link_verified_text("John 3:16")
        self.assertEqual(path.read_bytes(), before)
        with tempfile.TemporaryDirectory() as directory:
            outside = Path(directory) / "outside.md"
            outside.write_text("###### 16\nOUTSIDE\n", encoding="utf-8")
            path.unlink()
            path.symlink_to(outside)
            with self.assertRaisesRegex(ValueError, "outside the vault"):
                self.linker.read_passage("John 3:16")


if __name__ == "__main__":
    unittest.main()
