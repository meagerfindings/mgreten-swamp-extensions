import {
  assertEquals,
  assertObjectMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.13";
import { model } from "./bible_linker.ts";

Deno.test("public methods use configured roots without writing notes", async () => {
  const root = await Deno.makeTempDir();
  try {
    const bibleRoot = `${root}/Scriptures`;
    const chapter = `${bibleRoot}/John/John 3.md`;
    const original = "###### 16\nSIXTEEN\n\n###### 17\nSEVENTEEN\n";
    await Deno.mkdir(`${bibleRoot}/John`, { recursive: true });
    await Deno.writeTextFile(chapter, original);
    const results: unknown[] = [];
    const context = {
      globalArgs: { vaultRoot: root, bibleRoot },
      logger: { info: () => {} },
      writeResource: (_spec: string, name: string, data: unknown) => {
        results.push(data);
        return Promise.resolve({ name });
      },
    };
    assertEquals(
      await model.methods.link.execute({ text: "Jn 3:17; John 3:18" }, context),
      {
        dataHandles: [{ name: "link" }],
      },
    );
    assertEquals(results[0], {
      text: "[[John 3#17|Jn 3:17]]; John 3:18",
      linkedCount: 1,
      errors: ["John 3:18: Verse 18 not found in John 3"],
    });
    await model.methods.passage.execute({ reference: "John 3:16-17" }, context);
    assertEquals(results[1], {
      reference: "John 3:16-17",
      file: "Scriptures/John/John 3.md",
      link: "[[John 3#16|John 3:16-17]]",
      verses: [{ number: 16, text: "SIXTEEN" }, {
        number: 17,
        text: "SEVENTEEN",
      }],
      markdown: "[[John 3#16|John 3:16-17]]\n\n> SIXTEEN\n\n> SEVENTEEN",
    });
    await assertRejects(
      () => model.methods.passage.execute({ reference: "John 3:18" }, context),
      Error,
      "Verse 18 not found",
    );
    await assertRejects(
      () =>
        model.methods.link.execute({ text: "John 3:16" }, {
          ...context,
          signal: AbortSignal.abort(),
        }),
    );
    assertEquals(results.length, 2);
    assertEquals(await Deno.readTextFile(chapter), original);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("reference, Markdown and filesystem contracts through public methods", async (t) => {
  const root = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();
  try {
    const bibleRoot = `${root}/Scriptures`;
    const chapter = async (book: string, number: number, content: string) => {
      await Deno.mkdir(`${bibleRoot}/${book}`, { recursive: true });
      const path = `${bibleRoot}/${book}/${book} ${number}.md`;
      await Deno.writeTextFile(path, content);
      return path;
    };
    const john = await chapter(
      "John",
      3,
      "###### 16\nSIXTEEN\n\n###### 17\nSEVENTEEN\n\n## Next section\nNot a verse.\n\n###### 18\n<mark>EIGHTEEN</mark>\nSECOND LINE\n",
    );
    await chapter("1 Corinthians", 13, "###### 3\nTHREE\n\n###### 4\nFOUR\n");
    await chapter("Jude", 1, "###### 3\nJUDE THREE\n");
    await chapter("Song of Solomon", 2, "###### 1\nSONG ONE\n");
    let result: unknown;
    const context = {
      globalArgs: { vaultRoot: root, bibleRoot },
      logger: { info: () => {} },
      writeResource: (_spec: string, name: string, data: unknown) => {
        result = data;
        return Promise.resolve({ name });
      },
    };
    const link = async (text: string) => {
      await model.methods.link.execute({ text }, context);
      return result;
    };
    const passage = async (reference: string) => {
      await model.methods.passage.execute({ reference }, context);
      return result;
    };

    await t.step(
      "labels, abbreviations, punctuation and idempotency",
      async () => {
        const source =
          "**(Jn 3,16–18)**, 1Cor 13:3-4; Jude 3 and Song of Solomon 2:1.";
        const expected =
          "**([[John 3#16|Jn 3,16–18]])**, [[1 Corinthians 13#3|1Cor 13:3-4]]; [[Jude 1#3|Jude 3]] and [[Song of Solomon 2#1|Song of Solomon 2:1]].";
        assertEquals(await link(source), {
          text: expected,
          linkedCount: 4,
          errors: [],
        });
        assertEquals(await link(expected), {
          text: expected,
          linkedCount: 0,
          errors: [],
        });
      },
    );

    await t.step(
      "existing links, code, frontmatter and HTML stay untouched",
      async () => {
        const protectedText = '---\nreference: "John 3:16"\n---\n' +
          "[[John 3#16|John 3:16]] ![[John 3#17]]\n" +
          "[John 3:16](https://example.test/John3:16)\n[John 3:16][ref]\n" +
          "`John 3:16`\n```md\nJohn 3:16\n```\n~~~\nJohn 3:16\n~~~\n" +
          '<!-- John 3:16 --> <a title="John 3:16">label</a>\n';
        assertEquals(await link(protectedText + "john 3:17"), {
          text: protectedText + "[[John 3#17|john 3:17]]",
          linkedCount: 1,
          errors: [],
        });
        assertEquals(await link("xJohn 3:16; J o h n 3:16"), {
          text: "xJohn 3:16; J o h n 3:16",
          linkedCount: 0,
          errors: [],
        });
      },
    );

    await t.step(
      "actual headings, annotations, CRLF and single-chapter references",
      async () => {
        assertObjectMatch(
          await passage("John 3:16–18") as Record<string, unknown>,
          {
            reference: "John 3:16-18",
            file: "Scriptures/John/John 3.md",
            verses: [{ number: 16, text: "SIXTEEN" }, {
              number: 17,
              text: "SEVENTEEN",
            }, { number: 18, text: "<mark>EIGHTEEN</mark>\nSECOND LINE" }],
            markdown:
              "[[John 3#16|John 3:16-18]]\n\n> SIXTEEN\n\n> SEVENTEEN\n\n> <mark>EIGHTEEN</mark>\n> SECOND LINE",
          },
        );
        assertObjectMatch(await passage("Jude 3") as Record<string, unknown>, {
          reference: "Jude 1:3",
          file: "Scriptures/Jude/Jude 1.md",
          verses: [{ number: 3, text: "JUDE THREE" }],
        });
        await chapter(
          "Psalms",
          1,
          "###### 1\r\nFIRST\r\n\r\n###### 2\r\nSECOND\r\n",
        );
        assertObjectMatch(
          await passage("Ps 1:1-2") as Record<string, unknown>,
          {
            verses: [{ number: 1, text: "FIRST" }, {
              number: 2,
              text: "SECOND",
            }],
          },
        );
      },
    );

    await t.step(
      "invalid or incomplete passages never become partial links",
      async () => {
        for (
          const reference of [
            "John 3:18-16",
            "John 3:0",
            "John 3:19",
            "John 4:1",
            "John 3:16-4:2",
            "John 3:16,18",
            "John 3:16:2",
            "John 3:16suffix",
            "John 3:999999999999999999999",
          ]
        ) {
          await assertRejects(() => passage(reference));
          const preview = await link(reference) as {
            text: string;
            linkedCount: number;
            errors: string[];
          };
          assertEquals(preview.text, reference);
          assertEquals(preview.linkedCount, 0);
          assertEquals(preview.errors.length > 0, true);
        }
        await chapter("John", 3, "###### 16\nSIXTEEN\n\n###### 18\nEIGHTEEN\n");
        await assertRejects(
          () => passage("John 3:16-18"),
          Error,
          "Verse 17 not found",
        );
      },
    );

    await t.step(
      "chapter and root symlinks cannot escape the configured folders",
      async () => {
        await Deno.writeTextFile(
          `${outside}/outside.md`,
          "###### 16\nOUTSIDE\n",
        );
        await Deno.remove(john);
        await Deno.symlink(`${outside}/outside.md`, john);
        await assertRejects(
          () => passage("John 3:16"),
          Error,
          "outside the vault",
        );
        await Deno.remove(john);
        await Deno.writeTextFile(`${root}/other.md`, "###### 16\nOTHER\n");
        await Deno.symlink(`${root}/other.md`, john);
        await assertRejects(
          () => passage("John 3:16"),
          Error,
          "outside the vault or Bible folder",
        );
        await Deno.symlink(outside, `${root}/external-bible`);
        await assertRejects(
          () =>
            model.methods.passage.execute({ reference: "John 3:16" }, {
              ...context,
              globalArgs: {
                vaultRoot: root,
                bibleRoot: `${root}/external-bible`,
              },
            }),
          Error,
          "Bible folder resolves outside the vault",
        );
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});
