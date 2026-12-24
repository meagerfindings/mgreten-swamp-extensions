import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { fileURLToPath } from "node:url";
import { model } from "./bible_linker.ts";

Deno.test("public methods use bundled helper and configured roots without writing notes", async () => {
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
      extensionFile: (path: string) =>
        fileURLToPath(new URL(path, import.meta.url)),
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

Deno.test("Python reference and Markdown contracts", async () => {
  const output = await new Deno.Command("python3", {
    args: [
      "-B",
      "-m",
      "unittest",
      "discover",
      "-s",
      fileURLToPath(new URL(".", import.meta.url)),
      "-p",
      "test_*.py",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
});
