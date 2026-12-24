#!/usr/bin/env python3
"""
Bible Verse Linker - Converts Bible verse references to Obsidian wiki links
Processes text containing verse references and replaces them with [[Book Chapter#verse|Book Chapter:verse]] format
"""

import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Tuple, Optional

# Bible book name mapping - abbreviations to full names
BOOK_MAPPING = {
    # Old Testament
    "gen": "Genesis", "genesis": "Genesis",
    "exo": "Exodus", "exodus": "Exodus",
    "lev": "Leviticus", "leviticus": "Leviticus",
    "num": "Numbers", "numbers": "Numbers",
    "deut": "Deuteronomy", "deuteronomy": "Deuteronomy",
    "josh": "Joshua", "joshua": "Joshua",
    "judg": "Judges", "judges": "Judges",
    "ruth": "Ruth",
    "1 sam": "1 Samuel", "1samuel": "1 Samuel", "1 sa": "1 Samuel",
    "2 sam": "2 Samuel", "2samuel": "2 Samuel", "2 sa": "2 Samuel",
    "1 kgs": "1 Kings", "1kings": "1 Kings",
    "2 kgs": "2 Kings", "2kings": "2 Kings",
    "1 chron": "1 Chronicles", "1chronicles": "1 Chronicles",
    "2 chron": "2 Chronicles", "2chronicles": "2 Chronicles",
    "ezra": "Ezra",
    "neh": "Nehemiah", "nehemiah": "Nehemiah",
    "esth": "Esther", "esther": "Esther",
    "job": "Job",
    "ps": "Psalms", "psa": "Psalms", "psalm": "Psalms", "psalms": "Psalms",
    "prov": "Proverbs", "proverbs": "Proverbs",
    "eccl": "Ecclesiastes", "ecclesiastes": "Ecclesiastes",
    "song": "Song of Solomon", "sos": "Song of Solomon", "song of solomon": "Song of Solomon",
    "isa": "Isaiah", "isaiah": "Isaiah",
    "jer": "Jeremiah", "jeremiah": "Jeremiah",
    "lam": "Lamentations", "lamentations": "Lamentations",
    "ezek": "Ezekiel", "ezekiel": "Ezekiel",
    "dan": "Daniel", "daniel": "Daniel",
    "hos": "Hosea", "hosea": "Hosea",
    "joel": "Joel",
    "amos": "Amos",
    "obad": "Obadiah", "obadiah": "Obadiah",
    "jonah": "Jonah",
    "mic": "Micah", "micah": "Micah",
    "nah": "Nahum", "nahum": "Nahum",
    "hab": "Habakkuk", "habakkuk": "Habakkuk",
    "zeph": "Zephaniah", "zephaniah": "Zephaniah",
    "hag": "Haggai", "haggai": "Haggai",
    "zech": "Zechariah", "zechariah": "Zechariah",
    "mal": "Malachi", "malachi": "Malachi",

    # New Testament
    "matt": "Matthew", "matthew": "Matthew", "mt": "Matthew",
    "mark": "Mark", "mk": "Mark", "mr": "Mark",
    "luke": "Luke", "lk": "Luke",
    "john": "John", "jn": "John",
    "acts": "Acts", "ac": "Acts",
    "rom": "Romans", "romans": "Romans", "ro": "Romans",
    "1 cor": "1 Corinthians", "1corinthians": "1 Corinthians", "1 co": "1 Corinthians", "1co": "1 Corinthians",
    "2 cor": "2 Corinthians", "2corinthians": "2 Corinthians", "2 co": "2 Corinthians", "2co": "2 Corinthians",
    "gal": "Galatians", "galatians": "Galatians", "ga": "Galatians",
    "eph": "Ephesians", "ephesians": "Ephesians",
    "phil": "Philippians", "philippians": "Philippians", "php": "Philippians",
    "col": "Colossians", "colossians": "Colossians",
    "1 thess": "1 Thessalonians", "1thessalonians": "1 Thessalonians", "1 th": "1 Thessalonians",
    "2 thess": "2 Thessalonians", "2thessalonians": "2 Thessalonians", "2 th": "2 Thessalonians",
    "1 tim": "1 Timothy", "1timothy": "1 Timothy",
    "2 tim": "2 Timothy", "2timothy": "2 Timothy",
    "titus": "Titus",
    "philem": "Philemon", "philemon": "Philemon",
    "heb": "Hebrews", "hebrews": "Hebrews",
    "jas": "James", "james": "James",
    "1 pet": "1 Peter", "1peter": "1 Peter", "1 pe": "1 Peter", "1pe": "1 Peter",
    "2 pet": "2 Peter", "2peter": "2 Peter", "2 pe": "2 Peter", "2pe": "2 Peter",
    "1 john": "1 John", "1 jn": "1 John", "1jn": "1 John",
    "2 john": "2 John", "2 jn": "2 John", "2jn": "2 John",
    "3 john": "3 John", "3 jn": "3 John", "3jn": "3 John",
    "jude": "Jude",
    "rev": "Revelation", "revelation": "Revelation", "re": "Revelation",
}

# Single-chapter books (default to chapter 1 if not specified)
SINGLE_CHAPTER_BOOKS = {
    "Obadiah", "Philemon", "2 John", "3 John", "Jude"
}

class VerseReference:
    """Represents a parsed Bible verse reference"""
    def __init__(self, book: str, chapter: int, start_verse: int, end_verse: Optional[int] = None):
        self.book = book
        self.chapter = chapter
        self.start_verse = start_verse
        self.end_verse = end_verse if end_verse else start_verse

    def __repr__(self):
        if self.start_verse == self.end_verse:
            return f"{self.book} {self.chapter}:{self.start_verse}"
        else:
            return f"{self.book} {self.chapter}:{self.start_verse}-{self.end_verse}"

    def to_wiki_link(self) -> str:
        """Convert to Obsidian wiki link format"""
        chapter_str = f"{self.book} {self.chapter}"
        if self.start_verse == self.end_verse:
            display = f"{self.book} {self.chapter}:{self.start_verse}"
            anchor = str(self.start_verse)
        else:
            display = f"{self.book} {self.chapter}:{self.start_verse}-{self.end_verse}"
            anchor = str(self.start_verse)
        return f"[[{chapter_str}#{anchor}|{display}]]"


class BibleVerseLinker:
    """Main processor for linking Bible verses"""

    def __init__(self, vault_root: str = None, bible_root: str = None):
        """Initialize linker with optional vault root for validation"""
        if vault_root:
            self.vault_root = Path(vault_root)
        else:
            # Default to current working directory
            self.vault_root = Path.cwd()
        self.bible_root = Path(bible_root) if bible_root else self.vault_root / "Books/The Bible (ESV)"

    def normalize_book_name(self, book_input: str) -> Optional[str]:
        """Convert abbreviations and variations to canonical book name"""
        normalized = book_input.strip().lower()

        # Direct lookup
        if normalized in BOOK_MAPPING:
            return BOOK_MAPPING[normalized]

        # Try without spaces
        no_space = normalized.replace(" ", "")
        for key, value in BOOK_MAPPING.items():
            if key.replace(" ", "") == no_space:
                return value

        return None

    def parse_verse_reference(self, reference: str) -> Optional[VerseReference]:
        """
        Parse a verse reference string into components
        Supports formats:
        - Book Chapter:Verse
        - Book Chapter:Verse-EndVerse (with hyphen or en-dash)
        - Book Chapter,Verse
        - Book Chapter,Verse-EndVerse
        - BookChapter:Verse (no space between book and chapter)
        """
        # Pattern: (optional number prefix + Book name) (chapter:verse) (optional range)
        # e.g., "John 3:16", "1 Corinthians 13:1-13", "Ps 91:1-2", "Jn17:24", "Ro 8:29–30"
        # Use capitalized pattern to match only properly capitalized book names
        # Limit to 3 words maximum for book names (e.g., "Song of Solomon")
        # Use space/tab only, not \s, to avoid newline matches
        pattern = r'^((?:\d+[ \t]+)?[A-Z][a-z]*(?:[ \t]+[A-Z][a-z]*){0,2})[ \t]*(\d+)[:, ]+(\d+)(?:[-–](\d+))?$'
        match = re.match(pattern, reference.strip())

        if not match:
            return None

        book_input, chapter_str, start_verse_str, end_verse_str = match.groups()

        # Normalize book name
        book_name = self.normalize_book_name(book_input)
        if not book_name:
            return None

        try:
            chapter = int(chapter_str)
            start_verse = int(start_verse_str)
            end_verse = int(end_verse_str) if end_verse_str else None
        except ValueError:
            return None

        return VerseReference(book_name, chapter, start_verse, end_verse)

    def find_verse_references(self, text: str) -> List[Tuple[str, VerseReference]]:
        """
        Find all Bible verse references in text
        Returns list of (matched_text, parsed_reference) tuples
        Skips references that are already inside [[...]] wiki links
        """
        # Pattern to match Bible verse references
        # Matches patterns like: John 3:16, Rom 5:8, Ps 91:1-2, Matt 5:3, 1 Pe 2:9, Jn17:24, etc.
        # Handles both full names (capitalized) and abbreviations (mixed case)
        # Book name: optional number + 1-3 capitalized words (handles abbreviations like "Ps", "Rom", full names like "John", multi-word like "Song of Solomon")
        # Allows optional spaces between book and chapter, and supports both hyphens and en-dashes
        # Use (?:^|(?<=\s)) to anchor at start of string or after whitespace, preventing mid-word matches
        # Exactly 3 optional word patterns to limit scope
        pattern = r'(?:^|(?<=\s))((?:\d+[ \t]+)?[A-Z][a-z]*(?:[ \t]+[A-Z][a-z]*){0,2})[ \t]*(\d+)[:, ]+(\d+)(?:[-–](\d+))?(?=\b)'

        # Find all wiki link regions to skip
        wiki_link_pattern = r'\[\[.*?\]\]'
        wiki_regions = [(m.start(), m.end()) for m in re.finditer(wiki_link_pattern, text)]

        def is_in_wiki_link(pos: int) -> bool:
            """Check if position is inside a wiki link"""
            for start, end in wiki_regions:
                if start <= pos < end:
                    return True
            return False

        matches = []
        for match in re.finditer(pattern, text):
            full_match = match.group(0)

            # Skip if this match is inside an existing wiki link
            if is_in_wiki_link(match.start()):
                continue

            parsed = self.parse_verse_reference(full_match)
            if parsed:
                matches.append((full_match, parsed))

        return matches

    def clean_nested_wiki_links(self, text: str) -> str:
        """
        Remove nested wiki links that resulted from re-running the linker on already-converted text
        Converts [[Book#verse|[[Book#verse|text]]]] back to [[Book#verse|text]]
        """
        # Keep removing innermost nested brackets until no more nesting is found
        max_iterations = 10
        for _ in range(max_iterations):
            # Match innermost nested pattern: [[anchor|...[[anchor|text]]...]]
            # This pattern captures the innermost nested [[...]] and removes one layer
            pattern = r'\[\[([^\[\]]+)\|([^\[\]]*)\[\[([^\[\]]+)\|([^\]]+)\]\]([^\]]*)\]\]'
            new_text = re.sub(pattern, r'[[\1|\2\4\5]]', text)
            if new_text == text:
                break
            text = new_text
        return text

    def link_verses_in_text(self, text: str) -> Tuple[str, List[str]]:
        """
        Replace all verse references in text with wiki links
        Returns (modified_text, error_messages)
        """
        # First, clean up any nested wiki links from previous runs
        text = self.clean_nested_wiki_links(text)

        errors = []

        # Find all references with their positions
        matches = list(re.finditer(r'(?:^|(?<=\s))((?:\d+[ \t]+)?[A-Z][a-z]*(?:[ \t]+[A-Z][a-z]*){0,2})[ \t]*(\d+)[:, ]+(\d+)(?:[-–](\d+))?(?=\b)', text))

        # Find all wiki link regions to skip
        wiki_link_pattern = r'\[\[.*?\]\]'
        wiki_regions = [(m.start(), m.end()) for m in re.finditer(wiki_link_pattern, text)]

        def is_in_wiki_link(pos: int) -> bool:
            """Check if position is inside a wiki link"""
            for start, end in wiki_regions:
                if start <= pos < end:
                    return True
            return False

        # Collect valid matches first (before any modifications)
        valid_matches = []
        for match in matches:
            if not is_in_wiki_link(match.start()):
                matched_text = match.group(0)
                parsed = self.parse_verse_reference(matched_text)
                if parsed:
                    valid_matches.append((match.start(), match.end(), matched_text, parsed))

        # Process in reverse order so position changes don't affect earlier indices
        modified_text = text
        for start, end, matched_text, verse_ref in reversed(valid_matches):
            try:
                wiki_link = verse_ref.to_wiki_link()
                modified_text = modified_text[:start] + wiki_link + modified_text[end:]
            except Exception as e:
                errors.append(f"⚠ Error processing '{matched_text}': {str(e)}")

        return modified_text, errors

    def process_file(self, file_path: str) -> Tuple[str, List[str]]:
        """
        Process a file and return modified content with any errors
        """
        try:
            with open(file_path, 'r', encoding='utf-8') as f:
                content = f.read()
        except FileNotFoundError:
            return "", [f"⚠ File not found: {file_path}"]
        except Exception as e:
            return "", [f"⚠ Error reading file: {str(e)}"]

        return self.link_verses_in_text(content)

    def process_text(self, text: str) -> Tuple[str, List[str]]:
        """
        Process text and return modified content with any errors
        """
        return self.link_verses_in_text(text)

    def verified_reference_pattern(self):
        """Match known books, leaving verse validation to the local Bible."""
        names = set(BOOK_MAPPING) | set(BOOK_MAPPING.values())
        books = "|".join(
            r"[ \t]*".join(re.escape(word) for word in name.split())
            for name in sorted(names, key=len, reverse=True)
        )
        return re.compile(
            rf"(?<![\w])(?P<book>{books})[ \t]*"
            r"(?P<numbers>\d+(?:[ \t]*[:,][ \t]*\d+)?"
            r"(?:[ \t]*[-–][ \t]*\d+(?:[ \t]*:[ \t]*\d+)?)?)"
            r"(?![\w])", re.IGNORECASE,
        )

    def read_passage(self, reference: str) -> dict:
        """Read a single same-chapter passage, checking every actual heading."""
        match = self.verified_reference_pattern().fullmatch(reference.strip())
        if not match:
            raise ValueError(f"Unsupported Bible reference: {reference}")
        book = self.normalize_book_name(match.group("book"))
        numbers = re.sub(r"[ \t]", "", match.group("numbers"))
        parts = re.fullmatch(r"(\d+)[:,](\d+)(?:[-–](\d+))?", numbers)
        if parts:
            chapter, start = int(parts[1]), int(parts[2])
            end = int(parts[3]) if parts[3] else start
        elif book in SINGLE_CHAPTER_BOOKS:
            parts = re.fullmatch(r"(\d+)(?:[-–](\d+))?", numbers)
            if not parts:
                raise ValueError(f"Unsupported Bible reference: {reference}")
            chapter, start = 1, int(parts[1])
            end = int(parts[2]) if parts[2] else start
        else:
            raise ValueError(f"A chapter and verse are required: {reference}")
        if min(chapter, start) < 1 or end < start:
            raise ValueError(f"Invalid verse range: {reference}")
        path = self.bible_root / book / f"{book} {chapter}.md"
        root = self.vault_root.resolve()
        if not path.resolve().is_relative_to(root) or not path.resolve().is_relative_to(self.bible_root.resolve()):
            raise ValueError("Bible chapter resolves outside the vault")
        content = path.read_text(encoding="utf-8")
        # Stop at any heading, including section titles between verses. Do not
        # use positional offsets: verse numbers come from their actual headings.
        verses = {
            int(m[1]): m[2].strip()
            for m in re.finditer(
                r"^######[ \t]+(\d+)[ \t]*\r?\n(.*?)(?=^#{1,6}[ \t]|\Z)",
                content, re.MULTILINE | re.DOTALL,
            )
        }
        if end > max(verses, default=0):
            raise ValueError(f"Verse {end} not found in {book} {chapter}")
        selected = []
        for number in range(start, end + 1):
            if not verses.get(number):
                raise ValueError(f"Verse {number} not found in {book} {chapter}")
            selected.append({"number": number, "text": verses[number]})
        link = VerseReference(book, chapter, start, end).to_wiki_link()
        return {
            "reference": str(VerseReference(book, chapter, start, end)),
            "file": path.relative_to(self.vault_root).as_posix(),
            "link": link,
            "verses": selected,
            "markdown": link + "\n\n" + "\n\n".join(
                "> " + verse["text"].replace("\n", "\n> ") for verse in selected
            ),
        }

    def link_verified_text(self, text: str) -> dict:
        """Preview links to real local verses; never write the source note."""
        # Leave existing links, code, frontmatter, comments and HTML tags alone.
        protected = re.compile(
            r"\A---[ \t]*\r?\n.*?\r?\n---[ \t]*(?:\r?\n|\Z)"
            r"|^(?P<fence>`{3,}|~{3,})[^\n]*\n.*?(?:^(?P=fence)[ \t]*$|\Z)"
            r"|(?P<ticks>`+).*?(?P=ticks)"
            r"|!?\[\[.*?\]\]"
            r"|!?\[[^\]\n]*\]\((?:\\.|[^()\\]|\([^()]*\))*\)"
            r"|!?\[[^\]\n]*\]\[[^\]\n]*\]"
            r"|<!--.*?-->|<[^>\n]+>",
            re.MULTILINE | re.DOTALL,
        )
        regions = [(m.start(), m.end()) for m in protected.finditer(text)]
        replacements, errors = [], []
        for match in self.verified_reference_pattern().finditer(text):
            if any(a < match.end() and match.start() < b for a, b in regions):
                continue
            reference = match.group()
            # Do not turn the beginning of a cross-chapter or verse-list
            # citation into a misleading link. Those forms need manual review.
            if re.match(r"[ \t]*[:,][ \t]*\d", text[match.end():]):
                errors.append(f"Unsupported compound reference near {reference}")
                continue
            try:
                passage = self.read_passage(reference)
            except (ValueError, OSError) as error:
                errors.append(f"{reference}: {error}")
                continue
            target = passage["link"].split("|", 1)[0]
            replacements.append((match.start(), match.end(), f"{target}|{reference}]]"))
        linked = text
        for start, end, replacement in reversed(replacements):
            linked = linked[:start] + replacement + linked[end:]
        return {"text": linked, "linkedCount": len(replacements), "errors": errors}


def main():
    """CLI interface for the Bible Verse Linker"""
    if len(sys.argv) == 4 and sys.argv[1:3] == ["--verified-json", "--vault-root"]:
        try:
            request = json.load(sys.stdin)
            linker = BibleVerseLinker(sys.argv[3], request["bibleRoot"])
            if request["method"] == "link":
                result = linker.link_verified_text(request["text"])
            elif request["method"] == "passage":
                result = linker.read_passage(request["reference"])
            else:
                raise ValueError("Unknown verified-linker method")
            print(json.dumps(result, ensure_ascii=False))
            return 0
        except (ValueError, OSError, KeyError) as error:
            print(str(error), file=sys.stderr)
            return 1
    if len(sys.argv) < 2:
        print("Usage: python bible_verse_linker.py <file_path>")
        print("   or: python bible_verse_linker.py --text '<text>'")
        print("   or: echo '<text>' | python bible_verse_linker.py")
        sys.exit(1)

    linker = BibleVerseLinker()

    # Handle different input methods
    if sys.argv[1] == "--text" and len(sys.argv) > 2:
        # Direct text argument
        text = sys.argv[2]
        modified_text, errors = linker.process_text(text)
    elif sys.argv[1].startswith("--"):
        print(f"Unknown option: {sys.argv[1]}")
        sys.exit(1)
    else:
        # File path
        file_path = sys.argv[1]
        modified_text, errors = linker.process_file(file_path)

    # Output results
    if errors:
        for error in errors:
            print(error, file=sys.stderr)

    print(modified_text)

    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
