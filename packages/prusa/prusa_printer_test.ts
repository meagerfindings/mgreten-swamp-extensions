import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { makePrinter } from "./prusa_printer.ts";

async function fixture() {
  const root = await Deno.makeTempDir();
  const bytes = new TextEncoder().encode(
    "; synthetic transport fixture, not printable\n",
  );
  const sha = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  )
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const gcodePath = `${root}/fixture.gcode`;
  const manifestPath = `${root}/manifest.json`;
  const artifact = {
    version: 1,
    gcodePath,
    gcodeSha256: sha,
    printerProfile: "Printer A HF",
    materialProfile: "PLA sample A",
    nozzleDiameter: 0.4,
    highFlow: true,
    filamentType: "PLA",
    createdAt: "2026-12-24T16:00:00.000Z",
  };
  await Deno.writeFile(gcodePath, bytes);
  await Deno.writeTextFile(manifestPath, JSON.stringify(artifact));
  let now = Date.parse("2026-12-24T16:05:00.000Z");
  const state = {
    serial: "TEST-A",
    nozzle: 0.4,
    status: "IDLE",
    download: "/api/files/usb/raw",
    putSupport: true,
    loseStart: false,
    corrupt: false,
    readOnly: false,
  };
  const remote = new Map<string, Uint8Array>();
  const mutations: { method: string; path: string; headers: Headers }[] = [];
  const model = makePrinter({
    secret: () => "test-secret-not-in-resources",
    now: () => now,
    stateRoot: () => `${root}/state`,
    fetch: ((input, init) =>
      Promise.resolve().then(() => {
        const path = new URL(String(input)).pathname;
        const headers = new Headers(init?.headers);
        assertEquals(headers.get("X-Api-Key"), "test-secret-not-in-resources");
        assertEquals(init?.redirect, "error");
        const method = init?.method ?? "GET";
        if (method === "PUT") {
          mutations.push({ method, path, headers });
          if (remote.has(path)) return new Response(null, { status: 409 });
          remote.set(path, new Uint8Array(init?.body as Uint8Array));
          return new Response(null, { status: 201 });
        }
        if (method === "POST") {
          mutations.push({ method, path, headers });
          state.status = "PRINTING";
          if (state.loseStart) {
            throw new TypeError(
              "Transport with test-secret-not-in-resources failed",
            );
          }
          return new Response(null, { status: 204 });
        }
        if (path === "/api/v1/job") {
          return state.status === "PRINTING"
            ? Response.json({
              id: 42,
              state: "PRINTING",
              file: { path: "/usb", name: "sample.gcode" },
            })
            : new Response(null, { status: 204 });
        }
        if (path === "/api/v1/info") {
          return Response.json({
            serial: state.serial,
            nozzle_diameter: state.nozzle,
          });
        }
        if (path === "/api/v1/status") {
          return Response.json({ printer: { state: state.status } });
        }
        if (path === "/api/version") {
          return Response.json({
            capabilities: { "upload-by-put": state.putSupport },
          });
        }
        if (path === "/api/v1/storage") {
          return Response.json({
            storage_list: [{
              path: "/usb",
              available: true,
              read_only: state.readOnly,
            }],
          });
        }
        if (path.startsWith("/api/v1/files/")) {
          return remote.has(path)
            ? Response.json({ refs: { download: state.download } })
            : new Response(null, { status: 404 });
        }
        if (path === "/api/files/usb/raw") {
          return new Response(state.corrupt ? "different data" : bytes);
        }
        return new Response(null, { status: 404 });
      })) as typeof fetch,
  });
  const writes: Record<string, unknown>[] = [];
  const context = {
    globalArgs: model.globalArguments.parse({
      endpoint: "http://printer.local/",
      apiKeyEnv: "TEST_PRUSA_KEY",
      expectedSerial: "TEST-A",
      printerProfile: "Printer A HF",
      nozzleDiameter: 0.4,
      highFlow: true,
    }),
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      model.resources.result.schema.parse(data);
      writes.push(data);
      return Promise.resolve({ name });
    },
  };
  const upload = {
    manifestPath,
    expectedGcodeSha256: sha,
    attemptId: "job-a",
    storage: "/usb",
  };
  const start = {
    attemptId: "job-a",
    expectedGcodeSha256: sha,
    expectedSerial: "TEST-A",
    bedClear: true as const,
    loadedMaterialProfile: "PLA sample A",
    confirmedAt: new Date(now).toISOString(),
  };
  return {
    model,
    context,
    artifact,
    root,
    writes,
    mutations,
    remote,
    state,
    upload,
    start,
    advance: (ms: number) => {
      now += ms;
    },
    close: () => Deno.remove(root, { recursive: true }),
  };
}

Deno.test("upload is verified and never starts; one explicit start is accepted and cannot replay", async () => {
  const f = await fixture();
  try {
    await f.model.methods.upload.execute(f.upload, f.context);
    assertEquals(f.state.status, "IDLE");
    assertEquals(f.mutations.map((m) => m.method), ["PUT"]);
    assertEquals(f.mutations[0].headers.has("Print-After-Upload"), false);
    assertEquals(f.mutations[0].headers.get("Overwrite"), "?0");
    await f.model.methods.start.execute(f.start, f.context);
    await assertRejects(
      () => f.model.methods.start.execute(f.start, f.context),
      Error,
      "not eligible",
    );
    assertEquals(f.mutations.map((m) => m.method), ["PUT", "POST"]);
    await f.model.methods.status.execute({ attemptId: "job-a" }, f.context);
    assertEquals(f.writes.at(-1)?.remoteVerified, true);
    assert(!JSON.stringify(f.writes).includes("test-secret"));
  } finally {
    await f.close();
  }
});

Deno.test("lost start response persists unknown state, blocks same and new attempt IDs, status never resends", async () => {
  const f = await fixture();
  try {
    await f.model.methods.upload.execute(f.upload, f.context);
    f.state.loseStart = true;
    await assertRejects(
      () => f.model.methods.start.execute(f.start, f.context),
      Error,
      "Start outcome unknown",
    );
    await assertRejects(
      () => f.model.methods.start.execute(f.start, f.context),
      Error,
      "unresolved attempt",
    );
    await assertRejects(
      () =>
        f.model.methods.upload.execute(
          { ...f.upload, attemptId: "bypass" },
          f.context,
        ),
      Error,
      "unresolved attempt",
    );
    await f.model.methods.status.execute({ attemptId: "job-a" }, f.context);
    assertEquals(f.mutations.filter((m) => m.method === "POST").length, 1);
    assertEquals(
      (f.writes.at(-1)?.attempt as { phase: string }).phase,
      "start_pending",
    );
  } finally {
    await f.close();
  }
});

Deno.test("target identity, nozzle, prepared profile, hash, capability and storage reject before mutation", async () => {
  for (
    const scenario of ["serial", "nozzle", "profile", "hash", "put", "storage"]
  ) {
    const f = await fixture();
    try {
      if (scenario === "serial") f.state.serial = "TEST-B";
      if (scenario === "nozzle") f.state.nozzle = 0.6;
      if (scenario === "profile") f.context.globalArgs.highFlow = false;
      if (scenario === "hash") {
        await Deno.writeTextFile(f.artifact.gcodePath, "changed");
      }
      if (scenario === "put") f.state.putSupport = false;
      if (scenario === "storage") f.state.readOnly = true;
      await assertRejects(() =>
        f.model.methods.upload.execute(f.upload, f.context)
      );
      assertEquals(f.mutations.length, 0, scenario);
    } finally {
      await f.close();
    }
  }
});

Deno.test("fresh confirmation binds material, hash, serial, idle state and unchanged local/remote bytes", async () => {
  for (
    const scenario of [
      "stale",
      "future",
      "material",
      "hash",
      "serial",
      "busy",
      "local",
      "remote",
    ]
  ) {
    const f = await fixture();
    try {
      await f.model.methods.upload.execute(f.upload, f.context);
      if (scenario === "stale") f.advance(600001);
      if (scenario === "future") f.advance(-1);
      if (scenario === "material") {
        f.start.loadedMaterialProfile = "different PLA";
      }
      if (scenario === "hash") f.start.expectedGcodeSha256 = "a".repeat(64);
      if (scenario === "serial") f.start.expectedSerial = "TEST-B";
      if (scenario === "busy") f.state.status = "BUSY";
      if (scenario === "local") {
        await Deno.writeTextFile(f.artifact.gcodePath, "changed");
      }
      if (scenario === "remote") f.state.corrupt = true;
      await assertRejects(() =>
        f.model.methods.start.execute(f.start, f.context)
      );
      assertEquals(
        f.mutations.filter((m) => m.method === "POST").length,
        0,
        scenario,
      );
    } finally {
      await f.close();
    }
  }
});

Deno.test("unsafe download references and corrupted upload remain fail-closed without credential forwarding", async () => {
  for (
    const download of [
      "https://outside.example/api/files/raw",
      "/non-api/raw",
      "/api/files/raw?key=value",
    ]
  ) {
    const f = await fixture();
    try {
      f.state.download = download;
      await assertRejects(
        () => f.model.methods.upload.execute(f.upload, f.context),
        Error,
        "Upload outcome unconfirmed",
      );
      await assertRejects(
        () => f.model.methods.start.execute(f.start, f.context),
        Error,
        "unresolved attempt",
      );
      assertEquals(f.mutations.map((m) => m.method), ["PUT"]);
    } finally {
      await f.close();
    }
  }
});

Deno.test("concurrent upload and duplicate ID cannot send twice", async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled([
      f.model.methods.upload.execute(f.upload, f.context),
      f.model.methods.upload.execute(f.upload, f.context),
    ]);
    assertEquals(results.filter((r) => r.status === "fulfilled").length, 1);
    await assertRejects(() =>
      f.model.methods.upload.execute(f.upload, f.context)
    );
    assertEquals(f.mutations.length, 1);
  } finally {
    await f.close();
  }
});

Deno.test("a consumed bed/material confirmation cannot authorize another attempt", async () => {
  const f = await fixture();
  try {
    await f.model.methods.upload.execute(f.upload, f.context);
    await f.model.methods.upload.execute(
      { ...f.upload, attemptId: "job-b" },
      f.context,
    );
    await f.model.methods.start.execute(f.start, f.context);
    f.state.status = "IDLE";
    await assertRejects(
      () =>
        f.model.methods.start.execute(
          { ...f.start, attemptId: "job-b" },
          f.context,
        ),
      Error,
      "already consumed",
    );
    f.advance(1);
    await f.model.methods.start.execute({
      ...f.start,
      attemptId: "job-b",
      confirmedAt: "2026-12-24T16:05:00.001Z",
    }, f.context);
    assertEquals(f.mutations.filter((m) => m.method === "POST").length, 2);
  } finally {
    await f.close();
  }
});

Deno.test("behavior configuration cannot select a different journal namespace", async () => {
  const f = await fixture();
  try {
    assertEquals(
      f.model.globalArguments.safeParse({
        ...f.context.globalArgs,
        stateDirectory: `${f.root}/bypass`,
      }).success,
      false,
    );
  } finally {
    await f.close();
  }
});
