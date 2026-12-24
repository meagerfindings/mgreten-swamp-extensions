import { z } from "npm:zod@4.6.7";
import { unzipSync } from "npm:fflate@0.8.3";

const absolute = z.string().min(1).max(4096).refine(
  (s) => s.startsWith("/") && !/\p{Cc}/u.test(s),
  "An absolute local path is required",
);
const label = z.string().min(1).max(256).refine(
  (s) => !s.startsWith("-") && !/\p{Cc}/u.test(s),
  "Invalid profile name",
);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const tokenSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("env"),
    name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  }).strict(),
  z.object({ kind: z.literal("file"), path: absolute }).strict(),
  z.object({ kind: z.literal("keychain"), service: label, account: label })
    .strict(),
]);
const globals = z.object({
  executable: absolute,
  expectedVersion: z.literal("3.0.0-beta1"),
  outputDirectory: absolute,
  timeoutMs: z.number().int().min(100).max(600000).default(120000),
  mcp: z.object({
    endpoint: z.string().refine((s) => {
      try {
        const u = new URL(s);
        return u.protocol === "http:" &&
          ["127.0.0.1", "[::1]"].includes(u.hostname) &&
          !u.username && !u.password && u.pathname === "/mcp" &&
          !u.search && !u.hash;
      } catch {
        return false;
      }
    }, "MCP must use a numeric loopback HTTP /mcp endpoint"),
    token: tokenSource,
  }).strict().optional(),
}).strict();
const settings = z.object({
  layerHeight: z.number().min(0.05).max(0.4),
  perimeters: z.number().int().min(1).max(10),
  infillPercent: z.number().int().min(0).max(100),
  infillPattern: z.enum(["gyroid", "grid", "rectilinear"]),
  supports: z.enum(["none", "enforcers_only", "everywhere"]),
}).strict();
const prepareArgs = z.object({
  sourcePath: absolute.refine(
    (s) => /\.stl$/i.test(s),
    "Only local STL is accepted",
  ),
  trustedLocalStl: z.literal(true),
  printerProfile: label,
  printProfile: label,
  toolPrintProfile: label,
  materialProfile: label,
  expectedPresetVersion: label,
  nozzleDiameter: z.number().min(0.2).max(1.2),
  highFlow: z.boolean(),
  filamentType: z.enum(["PLA", "PETG", "ABS", "ASA", "TPU"]),
  settings,
  // Transform geometry ourselves: no unproven slicer transform flags.
  scale: z.number().min(0.01).max(100).default(1),
  rotationDegrees: z.tuple([z.number(), z.number(), z.number()])
    .refine((v) => v.every((n) => Number.isFinite(n) && n >= -360 && n <= 360))
    .default([0, 0, 0]),
  expectedBoundsMm: z.tuple([
    z.number().positive(),
    z.number().positive(),
    z.number().positive(),
  ]),
}).strict();
const inspectArgs = z.object({
  includeMcp: z.boolean().default(false),
  presetKind: z.enum(["printer", "print", "tool_print", "material"]).optional(),
  configKeys: z.array(z.enum([
    "layer_height",
    "perimeters",
    "fill_density",
    "fill_pattern",
    "support_material",
    "nozzle_diameter",
    "nozzle_high_flow",
    "filament_type",
  ])).min(1).max(8).optional(),
}).strict();
const triple = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]);
/** Artifact contract consumed independently by the printer behavior. */
export const prepareManifest = z.object({
  version: z.literal(1),
  gcodePath: absolute,
  gcodeSha256: hash,
  printerProfile: label,
  materialProfile: label,
  nozzleDiameter: z.number().positive(),
  highFlow: z.boolean(),
  filamentType: prepareArgs.shape.filamentType,
  createdAt: z.iso.datetime(),
  sourceSha256: hash,
  projectPath: absolute,
  projectSha256: hash,
  effectiveConfigPath: absolute,
  effectiveConfigSha256: hash,
  executableVersion: z.string(),
  executableSha256: hash,
  presetVersion: z.string(),
  printProfile: label,
  toolPrintProfile: label,
  settings,
  scale: z.number(),
  rotationDegrees: triple,
  boundsMm: triple,
  estimates: z.object({
    printingTime: z.string().nullable(),
    filamentUsedMm: z.number().nonnegative().nullable(),
  }),
  warnings: z.array(z.string()),
  previewPath: absolute,
  previewSha256: hash,
  previewKind: z.literal("transformed-stl-projection"),
});
type Globals = z.infer<typeof globals>;
type Prepare = z.infer<typeof prepareArgs>;
type Context = {
  globalArgs: Globals;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};
type ProcessResult = { code: number; stdout: string; stderr: string };
/** Test seam; production uses direct argv execution, never a shell. */
export type Dependencies = {
  run: (
    executable: string,
    args: string[],
    signal: AbortSignal,
  ) => Promise<ProcessResult>;
  fetch: typeof fetch;
  readToken: (
    source: z.infer<typeof tokenSource>,
    signal: AbortSignal,
  ) => Promise<string>;
};
const MAX = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function fail(message: string): never {
  throw new Error(message);
}

async function bounded(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  max = MAX,
) {
  const reader = stream.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  const abort = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) {
        fail(
          "Operation cancelled or timed out; partial local outputs may exist",
        );
      }
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) fail("Output exceeds size limit");
      chunks.push(value);
    }
    if (signal.aborted) {
      fail("Operation cancelled or timed out; partial local outputs may exist");
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function runProcess(
  executable: string,
  args: string[],
  signal: AbortSignal,
): Promise<ProcessResult> {
  // In particular do not forward bearer-token environment variables to the slicer.
  const env: Record<string, string> = {};
  for (const name of ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER"]) {
    const value = Deno.env.get(name);
    if (value) env[name] = value;
  }
  const child = new Deno.Command(executable, {
    args,
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch { /* exited */ }
  };
  signal.addEventListener("abort", kill, { once: true });
  try {
    if (signal.aborted) kill();
    const [stdout, stderr, status] = await Promise.all([
      bounded(child.stdout, signal),
      bounded(child.stderr, signal),
      child.status,
    ]);
    if (signal.aborted) {
      fail("Operation cancelled or timed out; partial local outputs may exist");
    }
    return {
      code: status.code,
      stdout: decoder.decode(stdout),
      stderr: decoder.decode(stderr),
    };
  } finally {
    kill();
    await child.status;
    signal.removeEventListener("abort", kill);
  }
}
async function readLocal(path: string, max: number, privateFile = false) {
  const before = await Deno.lstat(path);
  if (
    !before.isFile || before.isSymlink || before.size > max ||
    (privateFile &&
      (before.uid !== Deno.uid() || ((before.mode ?? 0) & 0o077) !== 0))
  ) {
    fail("Invalid local file or unsafe permissions");
  }
  const file = await Deno.open(path, { read: true });
  try {
    const opened = await file.stat();
    if (
      !opened.isFile || opened.ino !== before.ino ||
      opened.dev !== before.dev || opened.size > max
    ) {
      fail("Local file changed while opening");
    }
    return await bounded(file.readable, new AbortController().signal, max);
  } finally {
    try {
      file.close();
    } catch { /* stream closed */ }
  }
}
const defaults: Dependencies = {
  run: runProcess,
  fetch: (...args) => globalThis.fetch(...args),
  async readToken(source, signal) {
    try {
      if (source.kind === "env") return Deno.env.get(source.name) ?? "";
      if (source.kind === "file") {
        return decoder.decode(await readLocal(source.path, 4096, true)).trim();
      }
      if (Deno.build.os !== "darwin") {
        fail("Keychain is only available on macOS");
      }
      const result = await runProcess("/usr/bin/security", [
        "find-generic-password",
        "-s",
        source.service,
        "-a",
        source.account,
        "-w",
      ], signal);
      if (result.code !== 0) fail("Credential unavailable");
      return result.stdout.trim();
    } catch {
      return fail("Unable to obtain MCP credential securely");
    }
  },
};
async function sha(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value)) {
    return `{${
      Object.keys(value).sort().map((k) =>
        `${JSON.stringify(k)}:${canonical(value[k])}`
      ).join(",")
    }}`;
  }
  return JSON.stringify(value);
}
function noCredentials(v: unknown) {
  if (Array.isArray(v)) {
    v.forEach(noCredentials);
    return;
  }
  if (!object(v)) return;
  for (const [key, value] of Object.entries(v)) {
    if (
      /(token|secret|password|api.?key|authorization|print_host|physical_printer)/i
        .test(key) &&
      value !== null && value !== "" &&
      !(Array.isArray(value) && value.length === 0)
    ) {
      fail("Export contains credential or printer-connection data");
    }
    noCredentials(value);
  }
}
function transformStl(bytes: Uint8Array, args: Prepare) {
  const points: number[][] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.length >= 84 && 84 + view.getUint32(80, true) * 50 === bytes.length
  ) {
    const count = view.getUint32(80, true);
    for (let t = 0; t < count; t++) {
      for (let p = 0; p < 3; p++) {
        const offset = 84 + t * 50 + 12 + p * 12;
        points.push(
          [0, 1, 2].map((i) => view.getFloat32(offset + i * 4, true)),
        );
      }
    }
  } else {
    const text = decoder.decode(bytes);
    if (!/^\s*solid\b/.test(text) || !/endsolid\b/.test(text)) {
      fail("Invalid STL");
    }
    const number = "([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)";
    const re = new RegExp(
      `\\bvertex\\s+${number}\\s+${number}\\s+${number}(?=\\s)`,
      "g",
    );
    for (const match of text.matchAll(re)) {
      points.push(match.slice(1).map(Number));
    }
  }
  if (!points.length || points.length % 3 || points.length > 3000000) {
    fail("Invalid or excessive STL triangles");
  }
  const low = [Infinity, Infinity, Infinity],
    high = [-Infinity, -Infinity, -Infinity];
  for (const point of points) {
    if (!point.every(Number.isFinite)) fail("Nonfinite STL coordinate");
    for (let axis = 0; axis < 3; axis++) {
      const radians = args.rotationDegrees[axis] * Math.PI / 180;
      const a = (axis + 1) % 3, b = (axis + 2) % 3;
      const x = point[a], y = point[b];
      point[a] = x * Math.cos(radians) - y * Math.sin(radians);
      point[b] = x * Math.sin(radians) + y * Math.cos(radians);
    }
    for (let axis = 0; axis < 3; axis++) {
      point[axis] *= args.scale;
      low[axis] = Math.min(low[axis], point[axis]);
      high[axis] = Math.max(high[axis], point[axis]);
    }
  }
  const bounds = triple.parse(high.map((n, i) => n - low[i]));
  if (
    bounds.some((n, i) =>
      n <= 0 || Math.abs(n - args.expectedBoundsMm[i]) > 0.02
    )
  ) fail("STL bounds do not match expectedBoundsMm");
  // Private neutral header; no source filename or arbitrary STL text reaches G-code.
  const out = new Uint8Array(84 + points.length / 3 * 50);
  const output = new DataView(out.buffer);
  output.setUint32(80, points.length / 3, true);
  points.forEach((point, index) =>
    point.forEach((n, axis) => {
      const normalized = n - low[axis];
      output.setFloat32(
        84 + Math.floor(index / 3) * 50 + 12 + (index % 3) * 12 + axis * 4,
        normalized,
        true,
      );
    })
  );
  return { bytes: out, bounds, preview: geometryPreview(points, low, bounds) };
}
function geometryPreview(
  points: number[][],
  low: number[],
  bounds: [number, number, number],
) {
  // Fixed-size outer envelopes from actual vertices, not an invented toolpath/render.
  const views = [[0, 1, "Top (X/Y)"], [0, 2, "Front (X/Z)"], [
    1,
    2,
    "Side (Y/Z)",
  ]] as const;
  const panels = views.map(([a, b, name], panel) => {
    const directions = Array.from(
      { length: 16 },
      (_, i) => [Math.cos(i * Math.PI / 8), Math.sin(i * Math.PI / 8)],
    );
    const scores = directions.map(() => -Infinity);
    const edge = directions.map(() => [0, 0]);
    for (const point of points) {
      const x = point[a] - low[a], y = point[b] - low[b];
      directions.forEach(([dx, dy], i) => {
        const score = x * dx + y * dy;
        if (score > scores[i]) {
          scores[i] = score;
          edge[i] = [x, y];
        }
      });
    }
    const scale = 180 / Math.max(bounds[a], bounds[b]);
    const polygon = edge.map(([x, y]) =>
      `${(20 + x * scale).toFixed(2)},${(220 - y * scale).toFixed(2)}`
    ).join(" ");
    return `<g transform="translate(${
      panel * 240
    } 0)"><text x="20" y="30">${name}</text><polygon points="${polygon}" fill="#b7d9ed" stroke="#24516a" stroke-width="1.5"/><text x="20" y="250">${
      bounds[a].toFixed(2)
    } × ${bounds[b].toFixed(2)} mm</text></g>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="340" viewBox="0 0 720 340" role="img" aria-labelledby="title desc"><title id="title">Transformed STL geometry, not toolpath proof</title><desc id="desc">Three 16-direction projected outer envelopes of transformed STL vertices. Holes and internal details are omitted. Bounds: ${
    bounds.map((n) => n.toFixed(2)).join(" × ")
  } mm.</desc><rect width="720" height="340" fill="white"/><g font-family="sans-serif" font-size="14" fill="#173447">${panels}<text x="20" y="290">Transformed STL geometry only — not sliced toolpaths or physical-fit proof.</text><text x="20" y="315">16-direction outer envelopes; holes and internal details omitted. Source: input.stl.</text></g></svg>`;
}
function projectJson(bytes: Uint8Array): Record<string, unknown> {
  const path = "Metadata/PrusaSlicer3_project.json";
  try {
    const files = unzipSync(bytes, {
      filter(entry) {
        if (entry.name !== path) return false;
        if (entry.originalSize > MAX) {
          fail("Project configuration exceeds limit");
        }
        return true;
      },
    });
    const parsed: unknown = JSON.parse(decoder.decode(files[path]));
    if (!object(parsed)) fail("Invalid project configuration");
    return parsed;
  } catch {
    return fail("Invalid 3MF effective configuration");
  }
}
function expectEqual(actual: unknown, expected: unknown, field: string) {
  if (canonical(actual) !== canonical(expected)) {
    fail(`Effective configuration mismatch: ${field}`);
  }
}
function single(v: unknown, name: string) {
  if (!Array.isArray(v) || v.length !== 1) {
    fail(`Expected single-tool value: ${name}`);
  }
  return v[0];
}
function validateConfig(config: Record<string, unknown>, args: Prepare) {
  noCredentials(config);
  const print = config.print_settings;
  const printer = config.printer_settings;
  const filament = config.filament_settings;
  const tool = config.toolprint_settings;
  if (
    !object(print) || !object(printer) || !object(filament) || !object(tool)
  ) fail("Incomplete native configuration");
  expectEqual(print.layer_height, args.settings.layerHeight, "layer_height");
  expectEqual(print.perimeters, args.settings.perimeters, "perimeters");
  expectEqual(print.fill_density, {
    value: args.settings.infillPercent,
    is_percent: true,
  }, "fill_density");
  expectEqual(print.fill_pattern, args.settings.infillPattern, "fill_pattern");
  expectEqual(
    print.support_material,
    args.settings.supports,
    "support_material",
  );
  expectEqual(print.post_process, [], "post_process");
  expectEqual(
    single(filament.filament_type, "filament_type"),
    args.filamentType,
    "filament_type",
  );
  // Do not accept per-tool/material/macro overrides that silently change bounded settings.
  for (const box of [tool, filament]) {
    for (
      const key of [
        "layer_height",
        "perimeters",
        "fill_density",
        "fill_pattern",
        "support_material",
      ]
    ) {
      if (key in box) {
        const override = single(box[key], key);
        if (override !== null) {
          expectEqual(override, print[key], `${key} override`);
        }
      }
    }
  }
  if (
    object(config.macro_overrides) && Object.keys(config.macro_overrides).length
  ) fail("Macro overrides are not supported");
}
function validateHardware(hardware: unknown, args: Prepare) {
  if (
    !object(hardware) || hardware.technology !== "fff" ||
    hardware.tool_count !== 1 || !object(hardware.tools)
  ) fail("Only single-tool FFF profiles are supported");
  const tool = hardware.tools["0"];
  if (
    Object.keys(hardware.tools).length !== 1 || !object(tool) ||
    !object(tool.features)
  ) fail("Missing single-tool hardware features");
  expectEqual(
    tool.features.nozzle_diameter,
    args.nozzleDiameter,
    "nozzle_diameter",
  );
  expectEqual(
    tool.features.nozzle_high_flow,
    args.highFlow,
    "nozzle_high_flow",
  );
  expectEqual(hardware.config_name, args.printerProfile, "printer profile");
  expectEqual(
    hardware.repo_version,
    args.expectedPresetVersion,
    "preset version",
  );
  return hardware;
}
function validateProject(project: Record<string, unknown>, args: Prepare) {
  noCredentials(project);
  const container = single(project.config_containers, "config_containers");
  if (
    !object(container) || !object(container.configuration) ||
    !object(container.preset)
  ) fail("Missing native project preset metadata");
  const preset = container.preset;
  // Native CLI printer names refer to the hardware configuration, not the
  // inherited printer preset name (which can legitimately differ).
  for (const [key, expected] of [["print", args.printProfile]] as const) {
    const entry = preset[key];
    if (!object(entry) || (entry.name !== expected && entry.id !== expected)) {
      fail(`Exported ${key} profile differs from selection`);
    }
  }
  for (
    const [key, expected] of [["materials", args.materialProfile], [
      "tools",
      args.toolPrintProfile,
    ]] as const
  ) {
    const entry = single(preset[key], key);
    if (!object(entry) || (entry.name !== expected && entry.id !== expected)) {
      fail(`Exported ${key} profile differs from selection`);
    }
  }
  const hardware = validateHardware(preset.hw_config, args);
  validateConfig(container.configuration, args);
  return { config: container.configuration, hardware };
}
function gcodeConfig(text: string) {
  const begin = "; prusaslicer_json_config = begin",
    end = "; prusaslicer_json_config = end";
  if (text.split(begin).length !== 2 || text.split(end).length !== 2) {
    fail("Missing or ambiguous G-code effective configuration");
  }
  try {
    const body = text.slice(
      text.indexOf(begin) + begin.length,
      text.indexOf(end),
    ).trim();
    const parsed: unknown = JSON.parse(
      body.split(/\r?\n/).map((line) => line.replace(/^; ?/, "")).join("\n"),
    );
    if (!object(parsed) || !object(parsed.presets) || !object(parsed.config)) {
      fail("Invalid G-code configuration");
    }
    noCredentials(parsed);
    return { config: parsed.presets, hardware: parsed.config.printer };
  } catch {
    return fail("Invalid G-code effective configuration");
  }
}
const cliFlags = [
  "--printer-profile",
  "--print-profile",
  "--tool-print-profile",
  "--material-profile",
  "--layer-height",
  "--perimeters",
  "--fill-density",
  "--fill-pattern",
  "--support-material",
  "--export-gcode",
  "--export-3mf",
  "--output",
];

/** Construct an isolated slicer behavior; MCP never exposes mutation methods. */
export function makeBehavior(overrides: Partial<Dependencies> = {}) {
  const deps = { ...defaults, ...overrides };
  async function scope<T>(
    ctx: Context,
    operation: (g: Globals, signal: AbortSignal) => Promise<T>,
  ) {
    const g = globals.parse(ctx.globalArgs);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, g.timeoutMs);
    ctx.signal?.addEventListener("abort", abort, { once: true });
    if (ctx.signal?.aborted) abort();
    let listener: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        listener = () =>
          reject(
            new Error(
              "Operation cancelled or timed out; partial local outputs may exist; no automatic retry",
            ),
          );
        controller.signal.addEventListener("abort", listener, { once: true });
      });
      if (controller.signal.aborted) {
        fail("Operation cancelled before execution");
      }
      return await Promise.race([operation(g, controller.signal), cancelled]);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      if (listener) controller.signal.removeEventListener("abort", listener);
      controller.abort();
    }
  }
  async function cli(g: Globals, args: string[], signal: AbortSignal) {
    try {
      if (signal.aborted) fail("Cancelled");
      const result = await deps.run(g.executable, args, signal);
      if (signal.aborted) fail("Cancelled");
      if (result.code !== 0) {
        fail(
          "PrusaSlicer command failed; inspect the local application and selected native profiles",
        );
      }
      if (result.stdout.length + result.stderr.length > MAX) {
        fail("CLI output exceeds limit");
      }
      return result.stdout + "\n" + result.stderr;
    } catch {
      return fail(
        "PrusaSlicer command failed or timed out; no retry or alternate engine was attempted",
      );
    }
  }
  async function inspectCli(g: Globals, signal: AbortSignal) {
    const executable = await Deno.realPath(g.executable);
    const executableSha256 = await sha(
      await readLocal(executable, 1024 * 1024 * 1024),
    );
    const versionOutput = await cli(g, ["--version"], signal);
    const match =
      /^(?:PrusaSlicer[- ]+)?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)(?=\s|\+|$)/m
        .exec(versionOutput.trim());
    if (!match || match[1] !== g.expectedVersion) {
      fail("PrusaSlicer executable version does not match pin");
    }
    let help = await cli(g, ["--help"], signal);
    if (help.includes("--help-fff")) {
      help += await cli(g, ["--help-fff"], signal);
    }
    const supportedFlags = cliFlags.filter((flag) => help.includes(flag));
    // Some builds split settings help; never assume unsupported options work.
    if (supportedFlags.length !== cliFlags.length) {
      fail("CLI help does not confirm all required preparation flags");
    }
    return { executableVersion: match[1], executableSha256, supportedFlags };
  }
  async function mcp(
    g: Globals,
    args: z.infer<typeof inspectArgs>,
    signal: AbortSignal,
  ) {
    if (!g.mcp) {
      fail(
        "MCP inspection requires explicit loopback endpoint and credential source",
      );
    }
    let token: string;
    try {
      token = await deps.readToken(g.mcp.token, signal);
    } catch {
      return fail("Unable to obtain MCP credential securely");
    }
    if (!/^[\x21-\x7e]{16,4096}$/.test(token)) fail("Invalid MCP credential");
    const redact = (value: unknown): unknown => {
      if (typeof value === "string") {
        try {
          const nested: unknown = JSON.parse(value);
          if (object(nested) || Array.isArray(nested)) {
            return JSON.stringify(redact(nested));
          }
        } catch { /* ordinary text */ }
        return value.split(token).join("[REDACTED]");
      }
      if (Array.isArray(value)) return value.map(redact);
      if (object(value)) {
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [
            k.split(token).join("[REDACTED]"),
            /(token|secret|password|api.?key|authorization)/i.test(k)
              ? "[REDACTED]"
              : redact(v),
          ]),
        );
      }
      return value;
    };
    let id = 0, session: string | null = null;
    async function rpc(
      method: string,
      params: Record<string, unknown>,
      notification = false,
    ) {
      try {
        if (signal.aborted) fail("Cancelled");
        const requestId = ++id;
        const response = await deps.fetch(g.mcp!.endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "Authorization": `Bearer ${token}`,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-03-26",
            ...(session ? { "Mcp-Session-Id": session } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            ...(notification ? {} : { id: requestId }),
            method,
            params,
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          fail("MCP HTTP failure");
        }
        const nextSession = response.headers.get("Mcp-Session-Id");
        if (nextSession) {
          if (!/^[\x21-\x7e]{1,256}$/.test(nextSession)) {
            fail("Invalid MCP session");
          }
          session = nextSession;
        }
        if (notification) {
          await response.body?.cancel();
          return {};
        }
        if (!response.body) fail("Empty MCP response");
        const text = decoder.decode(await bounded(response.body, signal));
        let envelope: unknown;
        if (
          response.headers.get("Content-Type")?.includes("text/event-stream")
        ) {
          const events = text.split(/\r?\n\r?\n/).filter((event) =>
            event.split(/\r?\n/).some((line) => line.startsWith("data:"))
          );
          const messages = events.map((event) =>
            JSON.parse(
              event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart()).join("\n"),
            )
          );
          const matches = messages.filter((m) =>
            object(m) && m.id === requestId
          );
          if (matches.length !== 1) fail("Ambiguous MCP response");
          envelope = matches[0];
        } else envelope = JSON.parse(text);
        if (
          !object(envelope) || envelope.jsonrpc !== "2.0" ||
          envelope.id !== requestId || envelope.error ||
          !object(envelope.result)
        ) fail("Invalid MCP response");
        return envelope.result;
      } catch {
        return fail(
          "MCP inspection failed or timed out; no mutation or retry was attempted",
        );
      }
    }
    const info = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "swamp-prusaslicer", version: "1" },
    });
    if (
      info.protocolVersion !== "2025-03-26" || !object(info.serverInfo) ||
      !object(info.capabilities)
    ) fail("Unsupported MCP initialization response");
    await rpc("notifications/initialized", {}, true);
    const descriptors: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await rpc("tools/list", cursor ? { cursor } : {});
      if (
        !Array.isArray(page.tools) ||
        descriptors.length + page.tools.length > 1000
      ) fail("Invalid MCP tool discovery");
      for (const entry of page.tools) {
        if (
          !object(entry) || typeof entry.name !== "string" ||
          !object(entry.inputSchema) || entry.inputSchema.type !== "object"
        ) fail("Invalid MCP tool descriptor");
        if (descriptors.some((d) => d.name === entry.name)) {
          fail("Duplicate MCP tool");
        }
        descriptors.push(entry);
      }
      if (
        page.nextCursor !== undefined &&
        (typeof page.nextCursor !== "string" || !page.nextCursor ||
          cursors.has(page.nextCursor))
      ) fail("Invalid MCP pagination");
      cursor = page.nextCursor as string | undefined;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const call = async (name: string, parameters: Record<string, unknown>) => {
      if (
        !["get_state", "list_presets", "get_config"].includes(name) ||
        !descriptors.some((d) => d.name === name)
      ) fail("Required read-only MCP tool unavailable");
      const result = await rpc("tools/call", { name, arguments: parameters });
      if (
        result.isError === true || !Array.isArray(result.content) ||
        !result.content.every((item) =>
          object(item) && item.type === "text" && typeof item.text === "string"
        )
      ) fail("Read-only MCP tool returned an invalid or failed result");
      return result;
    };
    const state = await call("get_state", {});
    const presets = args.presetKind
      ? await call("list_presets", {
        kind: args.presetKind,
        index: 0,
        search: "",
      })
      : null;
    const config = args.configKeys
      ? await call("get_config", { keys: args.configKeys })
      : null;
    return redact({
      serverInfo: info.serverInfo,
      tools: descriptors.map((d) => ({
        name: d.name,
        inputSchema: d.inputSchema,
      })),
      state,
      presets,
      config,
    });
  }
  return {
    type: "@mgreten/prusaslicer",
    version: "2026.12.24.1",
    globalArguments: globals,
    resources: {
      inspection: {
        description:
          "Verified CLI capabilities and optional read-only MCP inspection",
        schema: z.object({
          executableVersion: z.string(),
          executableSha256: hash,
          supportedFlags: z.array(z.string()),
          mcp: z.unknown().nullable(),
        }),
        lifetime: "infinite" as const,
        garbageCollection: 10,
      },
      preparation: {
        description: "Validated preparation manifest and local manifest path",
        schema: prepareManifest.extend({ manifestPath: absolute }),
        lifetime: "infinite" as const,
        garbageCollection: 10,
      },
    },
    methods: {
      inspect: {
        description:
          "Verify pinned CLI version/help; optionally discover and call only fixed read-only MCP inspection tools",
        arguments: inspectArgs,
        execute: async (input: z.infer<typeof inspectArgs>, ctx: Context) => {
          const args = inspectArgs.parse(input);
          if (!args.includeMcp && (args.presetKind || args.configKeys)) {
            fail("MCP inspection must be explicitly enabled");
          }
          return await scope(ctx, async (g, signal) => {
            const cliInfo = await inspectCli(g, signal);
            const result = {
              ...cliInfo,
              mcp: args.includeMcp ? await mcp(g, args, signal) : null,
            };
            if (signal.aborted) fail("Cancelled");
            return {
              dataHandles: [
                await ctx.writeResource("inspection", "inspection", result),
              ],
            };
          });
        },
      },
      prepare: {
        description:
          "Prepare trusted local STL using native named profiles; validate 3MF and G-code effective config before issuing a manifest. Never upload or print",
        arguments: prepareArgs,
        execute: async (input: Prepare, ctx: Context) => {
          const args = prepareArgs.parse(input);
          return await scope(ctx, async (g, signal) => {
            const cliInfo = await inspectCli(g, signal);
            const source = await readLocal(args.sourcePath, 128 * 1024 * 1024);
            const geometry = transformStl(source, args);
            const root = await Deno.realPath(g.outputDirectory);
            const rootStat = await Deno.stat(root);
            if (
              !rootStat.isDirectory || rootStat.uid !== Deno.uid() ||
              ((rootStat.mode ?? 0) & 0o022)
            ) {
              fail(
                "Output directory must be owned by the current user and not writable by others",
              );
            }
            const job = await Deno.makeTempDir({
              dir: root,
              prefix: "prepare-",
            });
            await Deno.chmod(job, 0o700);
            const stlPath = `${job}/input.stl`,
              projectPath = `${job}/project.3mf`,
              gcodePath = `${job}/print.gcode`;
            const effectiveConfigPath = `${job}/effective-config.json`,
              manifestPath = `${job}/manifest.json`,
              previewPath = `${job}/geometry-preview.svg`;
            await Deno.writeFile(stlPath, geometry.bytes, {
              createNew: true,
              mode: 0o600,
            });
            const previewBytes = encoder.encode(geometry.preview);
            await Deno.writeFile(previewPath, previewBytes, {
              createNew: true,
              mode: 0o600,
            });
            const native = [
              "--printer-profile",
              args.printerProfile,
              "--print-profile",
              args.printProfile,
              "--tool-print-profile",
              args.toolPrintProfile,
              "--material-profile",
              args.materialProfile,
              "--layer-height",
              String(args.settings.layerHeight),
              "--perimeters",
              String(args.settings.perimeters),
              "--fill-density",
              `${args.settings.infillPercent}%`,
              "--fill-pattern",
              args.settings.infillPattern,
              "--support-material",
              args.settings.supports,
            ];
            // Validate resolved profiles, including absence of post-processing scripts, BEFORE slicing.
            await cli(g, [
              ...native,
              "--export-3mf",
              "--output",
              projectPath,
              stlPath,
            ], signal);
            const projectBytes = await readLocal(
              projectPath,
              256 * 1024 * 1024,
            );
            const validated = validateProject(projectJson(projectBytes), args);
            const config = validated.config;
            await cli(g, [
              ...native,
              "--export-gcode",
              "--output",
              gcodePath,
              stlPath,
            ], signal);
            const gcode = await readLocal(gcodePath, 256 * 1024 * 1024);
            const text = decoder.decode(gcode);
            if (
              !/^; generated by PrusaSlicer\b/m.test(text) ||
              !/^G[01]\s+.*[XYZ]/m.test(text)
            ) fail("Output is not nonempty text PrusaSlicer G-code");
            const emitted = gcodeConfig(text);
            validateConfig(emitted.config, args);
            validateHardware(emitted.hardware, args);
            expectEqual(
              emitted.config,
              config,
              "3MF versus G-code full effective configuration",
            );
            // config_id is generated independently by each native CLI process;
            // it is not hardware identity. All other fields must agree.
            const stableHardware = (value: Record<string, unknown>) =>
              Object.fromEntries(
                Object.entries(value).filter(([k]) => k !== "config_id"),
              );
            expectEqual(
              stableHardware(validateHardware(emitted.hardware, args)),
              stableHardware(validated.hardware),
              "3MF versus G-code hardware",
            );
            const configBytes = encoder.encode(canonical(config));
            await Deno.writeFile(effectiveConfigPath, configBytes, {
              createNew: true,
              mode: 0o600,
            });
            // Hash final bytes, not requests; reject files changed during preparation.
            expectEqual(
              await sha(await readLocal(projectPath, 256 * 1024 * 1024)),
              await sha(projectBytes),
              "project changed",
            );
            expectEqual(
              await sha(await readLocal(gcodePath, 256 * 1024 * 1024)),
              await sha(gcode),
              "G-code changed",
            );
            expectEqual(
              await sha(
                await readLocal(
                  await Deno.realPath(g.executable),
                  1024 * 1024 * 1024,
                ),
              ),
              cliInfo.executableSha256,
              "executable changed",
            );
            const time =
              /^; estimated printing time \(normal mode\) = (.{1,128})$/m.exec(
                text,
              )?.[1] ?? null;
            const filament = /^; filament used \[mm\] = ([\d.]+)\s*$/m.exec(
              text,
            )?.[1];
            const manifest = prepareManifest.parse({
              version: 1,
              gcodePath,
              gcodeSha256: await sha(gcode),
              printerProfile: args.printerProfile,
              materialProfile: args.materialProfile,
              nozzleDiameter: args.nozzleDiameter,
              highFlow: args.highFlow,
              filamentType: args.filamentType,
              createdAt: new Date().toISOString(),
              sourceSha256: await sha(source),
              projectPath,
              projectSha256: await sha(projectBytes),
              effectiveConfigPath,
              effectiveConfigSha256: await sha(configBytes),
              executableVersion: cliInfo.executableVersion,
              executableSha256: cliInfo.executableSha256,
              presetVersion: args.expectedPresetVersion,
              printProfile: args.printProfile,
              toolPrintProfile: args.toolPrintProfile,
              settings: args.settings,
              scale: args.scale,
              rotationDegrees: args.rotationDegrees,
              boundsMm: geometry.bounds,
              estimates: {
                printingTime: time,
                filamentUsedMm: filament === undefined
                  ? null
                  : Number(filament),
              },
              warnings: [
                "Bounds describe transformed input geometry, not all printer travel or physical fit.",
                "Preview shows transformed STL outer envelopes only; holes/internal detail are omitted. It does not verify toolpaths. Review the project and G-code before printing.",
              ],
              previewPath,
              previewSha256: await sha(previewBytes),
              previewKind: "transformed-stl-projection",
            });
            if (signal.aborted) {
              fail("Cancelled; partial local outputs may exist");
            }
            await Deno.writeTextFile(
              manifestPath,
              JSON.stringify(manifest, null, 2),
              { createNew: true, mode: 0o600 },
            );
            return {
              dataHandles: [
                await ctx.writeResource("preparation", "preparation", {
                  ...manifest,
                  manifestPath,
                }),
              ],
            };
          });
        },
      },
    },
  };
}

/** CLI-first local slicing with independently opt-in, read-only MCP inspection. */
export const model = {
  ...makeBehavior(),
  type: "@mgreten/prusaslicer",
  version: "2026.12.24.1",
};
