/** Verified links and passages from an existing local Markdown Bible. */
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "npm:zod@4.1.12";

const Globals = z.object({
  vaultRoot: z.string().refine(isAbsolute),
  bibleRoot: z.string().refine(isAbsolute),
});
// Swamp also supplies global arguments to method validation.
const LinkArgs = Globals.partial().extend({ text: z.string() });
const PassageArgs = Globals.partial().extend({ reference: z.string().min(1) });
const Result = z.union([
  z.object({
    text: z.string(),
    linkedCount: z.number().int().nonnegative(),
    errors: z.array(z.string()),
  }),
  z.object({
    reference: z.string(),
    file: z.string(),
    link: z.string(),
    verses: z.array(z.object({ number: z.number().int(), text: z.string() })),
    markdown: z.string(),
  }),
]);
type Context = {
  globalArgs: z.infer<typeof Globals>;
  logger: {
    info: (message: string, properties: Record<string, unknown>) => void;
  };
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: z.infer<typeof Result>,
  ) => Promise<{ name: string }>;
};

const Books: Record<string, string> = {
  Genesis: "gen",
  Exodus: "exo",
  Leviticus: "lev",
  Numbers: "num",
  Deuteronomy: "deut",
  Joshua: "josh",
  Judges: "judg",
  Ruth: "",
  "1 Samuel": "1 sam|1 sa",
  "2 Samuel": "2 sam|2 sa",
  "1 Kings": "1 kgs",
  "2 Kings": "2 kgs",
  "1 Chronicles": "1 chron",
  "2 Chronicles": "2 chron",
  Ezra: "",
  Nehemiah: "neh",
  Esther: "esth",
  Job: "",
  Psalms: "ps|psa|psalm",
  Proverbs: "prov",
  Ecclesiastes: "eccl",
  "Song of Solomon": "song|sos",
  Isaiah: "isa",
  Jeremiah: "jer",
  Lamentations: "lam",
  Ezekiel: "ezek",
  Daniel: "dan",
  Hosea: "hos",
  Joel: "",
  Amos: "",
  Obadiah: "obad",
  Jonah: "",
  Micah: "mic",
  Nahum: "nah",
  Habakkuk: "hab",
  Zephaniah: "zeph",
  Haggai: "hag",
  Zechariah: "zech",
  Malachi: "mal",
  Matthew: "matt|mt",
  Mark: "mk|mr",
  Luke: "lk",
  John: "jn",
  Acts: "ac",
  Romans: "rom|ro",
  "1 Corinthians": "1 cor|1 co",
  "2 Corinthians": "2 cor|2 co",
  Galatians: "gal|ga",
  Ephesians: "eph",
  Philippians: "phil|php",
  Colossians: "col",
  "1 Thessalonians": "1 thess|1 th",
  "2 Thessalonians": "2 thess|2 th",
  "1 Timothy": "1 tim",
  "2 Timothy": "2 tim",
  Titus: "",
  Philemon: "philem",
  Hebrews: "heb",
  James: "jas",
  "1 Peter": "1 pet|1 pe",
  "2 Peter": "2 pet|2 pe",
  "1 John": "1 jn",
  "2 John": "2 jn",
  "3 John": "3 jn",
  Jude: "",
  Revelation: "rev|re",
};
const normalize = (name: string) => name.toLowerCase().replace(/[ \t]/g, "");
const BookAliases = Object.entries(Books).flatMap(([name, aliases]) =>
  [name, ...aliases.split("|").filter(Boolean)].map((alias) =>
    [alias, name] as const
  )
);
const BookNames = new Map(
  BookAliases.map(([alias, name]) => [normalize(alias), name]),
);
const Reference = `(?<![\\p{L}\\p{N}_])(?<book>${
  BookAliases.map(([alias]) => alias).sort((a, b) => b.length - a.length)
    .map((name) => name.split(" ").join("[ \\t]*")).join("|")
})[ \\t]*(?<numbers>\\d+(?:[ \\t]*[:,][ \\t]*\\d+)?(?:[ \\t]*[-–][ \\t]*\\d+(?:[ \\t]*:[ \\t]*\\d+)?)?)(?![\\p{L}\\p{N}_])`;
const SingleChapterBooks = new Set([
  "Obadiah",
  "Philemon",
  "2 John",
  "3 John",
  "Jude",
]);

function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

async function readPassage(
  reference: string,
  config: z.infer<typeof Globals>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const citation = reference.trim();
  const match = new RegExp(Reference, "iu").exec(citation);
  if (!match || match.index !== 0 || match[0].length !== citation.length) {
    throw new Error(`Unsupported Bible reference: ${reference}`);
  }
  const book = BookNames.get(normalize(match.groups!.book))!;
  const numbers = match.groups!.numbers.replace(/[ \t]/g, "");
  const parts = /^(\d+)[:,](\d+)(?:[-–](\d+))?$/.exec(numbers);
  const single = SingleChapterBooks.has(book)
    ? /^(\d+)(?:[-–](\d+))?$/.exec(numbers)
    : null;
  if (!parts && !single) {
    throw new Error(`A chapter and verse are required: ${reference}`);
  }
  const chapter = parts ? Number(parts[1]) : 1;
  const start = Number(parts ? parts[2] : single![1]);
  const end = Number(parts ? parts[3] ?? parts[2] : single![2] ?? single![1]);
  if (
    ![chapter, start, end].every(Number.isSafeInteger) ||
    Math.min(chapter, start) < 1 || end < start
  ) {
    throw new Error(`Invalid verse range: ${reference}`);
  }
  const root = await Deno.realPath(config.vaultRoot);
  const bibleRoot = await Deno.realPath(config.bibleRoot);
  if (!within(root, bibleRoot)) {
    throw new Error("Bible folder resolves outside the vault");
  }
  const path = await Deno.realPath(
    join(bibleRoot, book, `${book} ${chapter}.md`),
  );
  if (!within(root, path) || !within(bibleRoot, path)) {
    throw new Error("Bible chapter resolves outside the vault or Bible folder");
  }
  const content = await Deno.readTextFile(path, { signal });
  const headings = new Map(
    [...content.matchAll(
      /^######[ \t]+(\d+)[ \t]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|(?![\s\S]))/gm,
    )]
      .map((verse) => [Number(verse[1]), verse[2].trim()] as const),
  );
  if (end > Math.max(0, ...headings.keys())) {
    throw new Error(`Verse ${end} not found in ${book} ${chapter}`);
  }
  const verses = [];
  for (let number = start; number <= end; number++) {
    const text = headings.get(number);
    if (!text) {
      throw new Error(`Verse ${number} not found in ${book} ${chapter}`);
    }
    verses.push({ number, text });
  }
  const canonical = `${book} ${chapter}:${start}${
    end === start ? "" : `-${end}`
  }`;
  const link = `[[${book} ${chapter}#${start}|${canonical}]]`;
  return {
    reference: canonical,
    file: relative(root, path).split(sep).join("/"),
    link,
    verses,
    markdown: link + "\n\n" +
      verses.map(({ text }) => "> " + text.replaceAll("\n", "\n> ")).join(
        "\n\n",
      ),
  };
}

async function linkText(
  text: string,
  config: z.infer<typeof Globals>,
  signal?: AbortSignal,
) {
  const protectedText =
    /(?<![\s\S])---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|(?![\s\S]))|^(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\k<fence>[ \t]*\r?$|(?![\s\S]))|(?<ticks>`+)[\s\S]*?\k<ticks>|!?\[\[[\s\S]*?\]\]|!?\[[^\]\n]*\]\((?:\\.|[^()\\]|\([^()]*\))*\)|!?\[[^\]\n]*\]\[[^\]\n]*\]|<!--[\s\S]*?-->|<[^>\n]+>/gm;
  const regions = [...text.matchAll(protectedText)].map((
    m,
  ) => [m.index, m.index + m[0].length]);
  const replacements: { start: number; end: number; text: string }[] = [];
  const errors: string[] = [];
  for (const match of text.matchAll(new RegExp(Reference, "giu"))) {
    signal?.throwIfAborted();
    const start = match.index;
    const end = start + match[0].length;
    if (regions.some(([a, b]) => a < end && start < b)) continue;
    const reference = match[0];
    if (/^[ \t]*[:,][ \t]*\d/.test(text.slice(end))) {
      errors.push(`Unsupported compound reference near ${reference}`);
      continue;
    }
    try {
      const passage = await readPassage(reference, config, signal);
      replacements.push({
        start,
        end,
        text: `${passage.link.split("|", 1)[0]}|${reference}]]`,
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      errors.push(`${reference}: ${error.message}`);
    }
  }
  let linked = text;
  for (const replacement of replacements.reverse()) {
    linked = linked.slice(0, replacement.start) + replacement.text +
      linked.slice(replacement.end);
  }
  return { text: linked, linkedCount: replacements.length, errors };
}

async function run(
  method: "link" | "passage",
  input: z.infer<typeof LinkArgs> | z.infer<typeof PassageArgs>,
  context: Context,
) {
  const config = Globals.parse(context.globalArgs);
  context.logger.info("Running Bible linker {method}", { method });
  context.signal?.throwIfAborted();
  const result = Result.parse(
    "text" in input
      ? await linkText(input.text, config, context.signal)
      : await readPassage(input.reference, config, context.signal),
  );
  context.signal?.throwIfAborted();
  const handle = await context.writeResource("result", method, result);
  context.logger.info("Completed Bible linker {method}", { method });
  return { dataHandles: [handle] };
}

/** Swamp behavior for verified local Bible links and passage quotations. */
export const model = {
  type: "@mgreten/vault-bible-linker",
  version: "2026.12.24.1",
  globalArguments: Globals,
  resources: {
    result: {
      description: "Local passage or link preview with validation errors",
      schema: Result,
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: {
    link: {
      description:
        "Preview verse links in Markdown using existing chapter files and numbered verse headings. Preserve linked/code text and report invalid references. Never write notes.",
      arguments: LinkArgs,
      execute: (args: z.infer<typeof LinkArgs>, context: Context) =>
        run("link", LinkArgs.parse(args), context),
    },
    passage: {
      description:
        "Read a same-chapter passage from an existing local Markdown Bible with its verse link and quotation. Accept full book names or abbreviations; never fetch or invent missing verses.",
      arguments: PassageArgs,
      execute: (args: z.infer<typeof PassageArgs>, context: Context) =>
        run("passage", PassageArgs.parse(args), context),
    },
  },
};
