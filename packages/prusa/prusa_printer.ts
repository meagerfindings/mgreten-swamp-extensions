import { z } from "npm:zod@4.6.7";
import { homedir } from "node:os";
import { dirname } from "node:path";

const absolute = z.string().startsWith("/").refine((s) => !s.includes("\0"));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const attemptId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const globals = z.object({
  endpoint: z.string().url().refine((s) => {
    const u = new URL(s);
    return ["http:", "https:"].includes(u.protocol) && !u.username &&
      !u.password && u.pathname === "/" && !u.search && !u.hash;
  }, "Use a printer origin without credentials, path or query"),
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  expectedSerial: z.string().min(1).max(128),
  printerProfile: z.string().min(1),
  nozzleDiameter: z.number().positive().max(2),
  highFlow: z.boolean(),
  timeoutMs: z.number().int().min(100).max(300000).default(30000),
}).strict();
const prepared = z.object({
  version: z.literal(1),
  gcodePath: absolute,
  gcodeSha256: hash,
  printerProfile: z.string(),
  materialProfile: z.string(),
  nozzleDiameter: z.number(),
  highFlow: z.boolean(),
  filamentType: z.enum(["PLA", "PETG", "ABS", "ASA", "TPU"]),
  createdAt: z.string().datetime(),
});
const uploadArgs = z.object({
  manifestPath: absolute,
  expectedGcodeSha256: hash,
  attemptId,
  storage: z.string().regex(/^\/[A-Za-z0-9_-]+$/),
});
const startArgs = z.object({
  attemptId,
  expectedGcodeSha256: hash,
  expectedSerial: z.string().min(1),
  bedClear: z.literal(true),
  loadedMaterialProfile: z.string().min(1),
  confirmedAt: z.string().datetime(),
});
const statusArgs = z.object({ attemptId: attemptId.optional() });
type Globals = z.infer<typeof globals>;
type Prepared = z.infer<typeof prepared>;
type Context = {
  globalArgs: Globals;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};
const journalSchema = z.object({
  version: z.literal(1),
  attemptId,
  endpoint: z.string(),
  serial: z.string(),
  filePath: z.string().regex(
    /^\/api\/v1\/files\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.gcode$/,
  ),
  artifact: prepared,
  phase: z.enum([
    "upload_pending",
    "uploaded",
    "start_pending",
    "start_accepted",
  ]),
  updatedAt: z.string().datetime(),
  confirmedAt: z.string().datetime().optional(),
});
type Journal = z.infer<typeof journalSchema>;
const MAX_FILE = 64 * 1024 * 1024;
const encoder = new TextEncoder();

/** Injectable network/clock/secret boundary; filesystem journals remain real. */
export type PrinterDependencies = {
  fetch: typeof fetch;
  secret: (environmentVariable: string) => string | undefined;
  now: () => number;
  stateRoot?: () => string;
};
const defaults: PrinterDependencies = {
  fetch: (...args) => globalThis.fetch(...args),
  secret: (name) => Deno.env.get(name),
  now: () => Date.now(),
};
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  )
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function syncDirectory(path: string) {
  const directory = await Deno.open(path, { read: true });
  try {
    await directory.sync();
  } finally {
    directory.close();
  }
}
async function durableDirectory(path: string): Promise<void> {
  try {
    if (!(await Deno.stat(path)).isDirectory) {
      throw new Error("State path is not a directory");
    }
    return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const parent = dirname(path);
  await durableDirectory(parent);
  try {
    await Deno.mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    if (!(await Deno.stat(path)).isDirectory) throw error;
  }
  await syncDirectory(path);
  await syncDirectory(parent);
}
async function boundedFile(path: string, max: number) {
  const f = await Deno.open(path, { read: true });
  try {
    const stat = await f.stat();
    if (!stat.isFile || stat.size < 1 || stat.size > max) {
      throw new Error("Invalid or oversized local artifact");
    }
    const buffer = new Uint8Array(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const n = await f.read(buffer.subarray(used));
      if (n === null) break;
      used += n;
    }
    if (used !== stat.size) throw new Error("Artifact changed while reading");
    return buffer.slice(0, used);
  } finally {
    f.close();
  }
}
async function localArtifact(path: string, expected: string) {
  const data = prepared.parse(JSON.parse(new TextDecoder().decode(
    await boundedFile(path, 1024 * 1024),
  )));
  const bytes = await boundedFile(data.gcodePath, MAX_FILE);
  if (data.gcodeSha256 !== expected || await digest(bytes) !== expected) {
    throw new Error("Prepared G-code no longer matches the reviewed hash");
  }
  return { data, bytes };
}
function checkProfile(config: Globals, artifact: Prepared) {
  if (
    config.printerProfile !== artifact.printerProfile ||
    config.nozzleDiameter !== artifact.nozzleDiameter ||
    config.highFlow !== artifact.highFlow
  ) throw new Error("Prepared printer/nozzle/HF profile does not match target");
}

/** Guarded PrusaLink upload/start; retries never replay a physical start. */
export function makePrinter(deps: PrinterDependencies = defaults) {
  function client(config: Globals, parent?: AbortSignal) {
    const secret = deps.secret(config.apiKeyEnv);
    if (!secret || /[\r\n]/.test(secret)) {
      throw new Error("Printer API key unavailable");
    }
    const base = new URL(config.endpoint);
    async function request(
      path: string,
      method = "GET",
      body?: Uint8Array<ArrayBuffer>,
    ) {
      const url = new URL(path, base);
      if (url.origin !== base.origin || !url.pathname.startsWith("/api/")) {
        throw new Error("Printer returned an invalid API reference");
      }
      const signal = parent
        ? AbortSignal.any([parent, AbortSignal.timeout(config.timeoutMs)])
        : AbortSignal.timeout(config.timeoutMs);
      let response: Response;
      try {
        response = await deps.fetch(url, {
          method,
          redirect: "error",
          signal,
          headers: {
            "X-Api-Key": secret!,
            Accept: "application/json",
            ...(body
              ? {
                "Content-Type": "application/octet-stream",
                "Overwrite": "?0",
              }
              : {}),
          },
          body,
        });
        if (response.status >= 400) {
          await response.body?.cancel();
          throw new Error(`Printer HTTP ${response.status}`);
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = response.body?.getReader();
        if (reader) {
          try {
            for (;;) {
              signal.throwIfAborted();
              const item = await reader.read();
              if (item.done) break;
              size += item.value.length;
              if (size > MAX_FILE) {
                throw new Error("Printer response exceeds limit");
              }
              chunks.push(item.value);
            }
          } finally {
            await reader.cancel();
          }
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        return { status: response.status, bytes };
      } catch (error) {
        if (
          error instanceof Error && /^Printer HTTP \d+$/.test(error.message)
        ) throw error;
        throw new Error(
          "Printer request failed; inspect attempt status before any further action",
        );
      }
    }
    async function json(path: string) {
      const response = await request(path);
      if (response.status === 204) return null;
      try {
        return JSON.parse(new TextDecoder().decode(response.bytes));
      } catch {
        throw new Error("Printer returned invalid JSON");
      }
    }
    async function inspect() {
      const info = z.object({ serial: z.string(), nozzle_diameter: z.number() })
        .passthrough().parse(await json("/api/v1/info"));
      if (
        info.serial !== config.expectedSerial ||
        info.nozzle_diameter !== config.nozzleDiameter
      ) {
        throw new Error(
          "Printer identity or installed nozzle does not match configuration",
        );
      }
      const status = z.object({
        printer: z.object({ state: z.string() }).passthrough(),
      })
        .passthrough().parse(await json("/api/v1/status"));
      const version = z.object({
        capabilities: z.record(z.string(), z.unknown()).optional(),
      })
        .passthrough().parse(await json("/api/version"));
      const storage = z.object({
        storage_list: z.array(
          z.object({
            path: z.string(),
            available: z.boolean(),
            read_only: z.boolean().optional(),
          }).passthrough(),
        ),
      }).passthrough().parse(await json("/api/v1/storage"));
      return { info, status, version, storage };
    }
    async function verifyRemote(path: string, expected: string) {
      const metadata = z.object({ refs: z.object({ download: z.string() }) })
        .passthrough().parse(await json(path));
      const download = new URL(metadata.refs.download, base);
      if (
        download.origin !== base.origin || download.search || download.hash ||
        !download.pathname.startsWith("/api/files/")
      ) {
        throw new Error("Unsafe printer download reference");
      }
      if (await digest((await request(download.pathname)).bytes) !== expected) {
        throw new Error("Uploaded bytes do not match the reviewed G-code");
      }
    }
    return { request, json, inspect, verifyRemote };
  }
  async function directory(config: Globals) {
    // Fixed per-user root; behavior definitions cannot create independent namespaces.
    const key = await digest(encoder.encode(config.expectedSerial));
    const base = absolute.parse(
      deps.stateRoot?.() ?? `${homedir()}/.local/state/swamp-prusa`,
    );
    const root = `${base}/${key}`;
    await durableDirectory(root);
    for (let path = root;; path = dirname(path)) {
      await syncDirectory(path);
      if (dirname(path) === path) break;
    }
    return root;
  }
  async function locked<T>(
    config: Globals,
    operation: (root: string) => Promise<T>,
  ) {
    const root = await directory(config);
    let lock: Deno.FsFile;
    try {
      lock = await Deno.open(`${root}/lock`, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
    } catch {
      throw new Error(
        "Printer is locked; inspect any outstanding attempt before removing a stale lock",
      );
    }
    try {
      for await (const file of Deno.readDir(root)) {
        if (!file.name.endsWith(".json")) continue;
        const record = journalSchema.parse(JSON.parse(new TextDecoder().decode(
          await boundedFile(`${root}/${file.name}`, 1024 * 1024),
        )));
        if (["upload_pending", "start_pending"].includes(record.phase)) {
          throw new Error(
            "Printer has an unresolved attempt; reconcile and inspect it before further mutations",
          );
        }
      }
      return await operation(root);
    } finally {
      lock.close();
      await Deno.remove(`${root}/lock`);
    }
  }
  async function save(root: string, journal: Journal, create = false) {
    const path = `${root}/${journal.attemptId}.json`;
    const target = create ? path : `${path}.next`;
    const f = await Deno.open(target, {
      write: true,
      createNew: true,
      mode: 0o600,
    });
    try {
      const bytes = encoder.encode(JSON.stringify(journal));
      let written = 0;
      while (written < bytes.length) {
        written += await f.write(bytes.subarray(written));
      }
      await f.sync();
    } finally {
      f.close();
    }
    if (!create) await Deno.rename(target, path);
    await syncDirectory(root);
  }
  async function load(root: string, id: string, config: Globals) {
    const entry = journalSchema.parse(JSON.parse(new TextDecoder().decode(
      await boundedFile(`${root}/${id}.json`, 1024 * 1024),
    )));
    if (
      entry.serial !== config.expectedSerial ||
      entry.endpoint !== config.endpoint || entry.attemptId !== id
    ) {
      throw new Error("Attempt belongs to a different printer");
    }
    checkProfile(config, entry.artifact);
    return entry;
  }
  async function write(ctx: Context, data: Record<string, unknown>) {
    return { dataHandles: [await ctx.writeResource("result", "result", data)] };
  }
  return {
    type: "@mgreten/prusa-printer",
    version: "2026.12.24.1",
    globalArguments: globals,
    resources: {
      result: {
        description: "Printer telemetry or durable attempt outcome",
        schema: z.object({
          info: z.object({ serial: z.string(), nozzle_diameter: z.number() })
            .passthrough().optional(),
          status: z.object({
            printer: z.object({ state: z.string() }).passthrough(),
          }).passthrough().optional(),
          version: z.record(z.string(), z.unknown()).optional(),
          storage: z.object({
            storage_list: z.array(z.record(z.string(), z.unknown())),
          }).optional(),
          attempt: journalSchema.nullable().optional(),
          remoteVerified: z.boolean().optional(),
          job: z.unknown().optional(),
        }),
        lifetime: "infinite" as const,
        garbageCollection: 20,
      },
    },
    methods: {
      status: {
        description:
          "Read identity/status/storage and reconcile an attempt without retrying any action",
        arguments: statusArgs,
        execute: async (args: z.infer<typeof statusArgs>, ctx: Context) => {
          const config = globals.parse(ctx.globalArgs);
          const parsed = statusArgs.parse(args);
          const c = client(config, ctx.signal);
          const snapshot = await c.inspect();
          const entry = parsed.attemptId
            ? await load(await directory(config), parsed.attemptId, config)
            : null;
          let remoteVerified = false;
          if (entry) {
            try {
              await c.verifyRemote(entry.filePath, entry.artifact.gcodeSha256);
              remoteVerified = true;
            } catch { /* Unknown or missing, never authorize a retry. */ }
          }
          return await write(ctx, {
            ...snapshot,
            attempt: entry,
            remoteVerified,
            job: await c.json("/api/v1/job"),
          });
        },
      },
      upload: {
        description:
          "Upload reviewed prepared G-code once, with no overwrite or automatic start",
        arguments: uploadArgs,
        execute: async (args: z.infer<typeof uploadArgs>, ctx: Context) => {
          const config = globals.parse(ctx.globalArgs);
          const parsed = uploadArgs.parse(args);
          return await locked(config, async (root) => {
            const { data, bytes } = await localArtifact(
              parsed.manifestPath,
              parsed.expectedGcodeSha256,
            );
            checkProfile(config, data);
            const c = client(config, ctx.signal);
            const snapshot = await c.inspect();
            if (snapshot.version.capabilities?.["upload-by-put"] !== true) {
              throw new Error(
                "Printer has not advertised upload-by-put support",
              );
            }
            const storage = snapshot.storage.storage_list.find((s) =>
              s.path === parsed.storage
            );
            if (!storage?.available || storage.read_only !== false) {
              throw new Error("Requested storage is not verified writable");
            }
            const entry: Journal = {
              version: 1,
              attemptId: parsed.attemptId,
              endpoint: config.endpoint,
              serial: config.expectedSerial,
              filePath: `/api/v1/files${parsed.storage}/swamp-${
                data.gcodeSha256.slice(0, 16)
              }-${parsed.attemptId}.gcode`,
              artifact: data,
              phase: "upload_pending",
              updatedAt: new Date(deps.now()).toISOString(),
            };
            await save(root, entry, true);
            try {
              const response = await c.request(entry.filePath, "PUT", bytes);
              if (response.status !== 201) {
                throw new Error("Unexpected upload response");
              }
              await c.verifyRemote(entry.filePath, data.gcodeSha256);
              entry.phase = "uploaded";
              entry.updatedAt = new Date(deps.now()).toISOString();
              await save(root, entry);
            } catch {
              throw new Error(
                "Upload outcome unconfirmed; use status with this attemptId, do not upload again",
              );
            }
            return await write(ctx, { attempt: entry });
          });
        },
      },
      start: {
        description:
          "Start one verified upload using fresh bed/material confirmation; never replay a start attempt",
        arguments: startArgs,
        execute: async (args: z.infer<typeof startArgs>, ctx: Context) => {
          const config = globals.parse(ctx.globalArgs);
          const parsed = startArgs.parse(args);
          return await locked(config, async (root) => {
            const entry = await load(root, parsed.attemptId, config);
            const age = deps.now() - Date.parse(parsed.confirmedAt);
            if (entry.phase !== "uploaded") {
              throw new Error(
                "Attempt is not eligible for start; reconcile instead of retrying",
              );
            }
            if (
              parsed.expectedSerial !== config.expectedSerial ||
              parsed.expectedGcodeSha256 !== entry.artifact.gcodeSha256 ||
              parsed.loadedMaterialProfile !== entry.artifact.materialProfile ||
              age < 0 || age > 10 * 60 * 1000
            ) {
              throw new Error(
                "Print confirmation is stale or does not match this printer/artifact/material",
              );
            }
            for await (const file of Deno.readDir(root)) {
              if (!file.name.endsWith(".json")) continue;
              const previous = await load(root, file.name.slice(0, -5), config);
              if (
                previous.confirmedAt &&
                Date.parse(parsed.confirmedAt) <= Date.parse(previous.updatedAt)
              ) {
                throw new Error(
                  "Bed/material confirmation was already consumed by a previous start",
                );
              }
            }
            const bytes = await boundedFile(entry.artifact.gcodePath, MAX_FILE);
            if (await digest(bytes) !== parsed.expectedGcodeSha256) {
              throw new Error("Reviewed local G-code changed");
            }
            const c = client(config, ctx.signal);
            await c.verifyRemote(entry.filePath, parsed.expectedGcodeSha256);
            const snapshot = await c.inspect();
            if (!["IDLE", "READY"].includes(snapshot.status.printer.state)) {
              throw new Error("Printer is not idle/ready");
            }
            if (await c.json("/api/v1/job") !== null) {
              throw new Error(
                "Printer still reports a job; clear and inspect it first",
              );
            }
            if (deps.now() - Date.parse(parsed.confirmedAt) > 10 * 60 * 1000) {
              throw new Error("Print confirmation expired during verification");
            }
            entry.phase = "start_pending";
            entry.confirmedAt = parsed.confirmedAt;
            entry.updatedAt = new Date(deps.now()).toISOString();
            await save(root, entry);
            try {
              const response = await c.request(entry.filePath, "POST");
              if (response.status !== 204) {
                throw new Error("Unexpected start response");
              }
              entry.phase = "start_accepted";
              entry.updatedAt = new Date(deps.now()).toISOString();
              await save(root, entry);
            } catch {
              throw new Error(
                "Start outcome unknown; use status and inspect the printer, never repeat start",
              );
            }
            return await write(ctx, { attempt: entry });
          });
        },
      },
    },
  };
}

/** Local PrusaLink control with persistent no-replay attempt records. */
export const model = {
  ...makePrinter(),
  type: "@mgreten/prusa-printer",
  version: "2026.12.24.1",
};
