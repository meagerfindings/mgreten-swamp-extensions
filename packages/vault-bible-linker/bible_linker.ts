/** Verified links and passages from an existing local Markdown Bible. */
import { isAbsolute } from "node:path";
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
  extensionFile: (relativePath: string) => string;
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

async function run(
  method: "link" | "passage",
  input: z.infer<typeof LinkArgs> | z.infer<typeof PassageArgs>,
  context: Context,
) {
  const config = Globals.parse(context.globalArgs);
  context.logger.info("Running Bible linker {method}", { method });
  const signal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(context.signal ? [context.signal] : []),
  ]);
  signal.throwIfAborted();
  const child = new Deno.Command("python3", {
    args: [
      "-I",
      "-B",
      context.extensionFile("bible_verse_linker.py"),
      "--verified-json",
      "--vault-root",
      config.vaultRoot,
    ],
    cwd: config.vaultRoot,
    signal,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  // Drain output while sending input so neither pipe can block the other.
  const [output, sent] = await Promise.allSettled([
    child.output(),
    (async () => {
      try {
        await writer.write(new TextEncoder().encode(JSON.stringify({
          ...input,
          method,
          bibleRoot: config.bibleRoot,
        })));
      } finally {
        await writer.close();
      }
    })(),
  ]);
  if (output.status === "rejected") throw output.reason;
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  if (!output.value.success) {
    throw new Error(decode(output.value.stderr).trim());
  }
  if (sent.status === "rejected") throw sent.reason;
  const result = Result.parse(JSON.parse(decode(output.value.stdout)));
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
