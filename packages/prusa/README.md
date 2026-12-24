# Prusa preparation and printer control

Prepare trusted local models with PrusaSlicer, then upload and start a reviewed
artifact through the printer's local PrusaLink API. Slicing never starts a
print. This extension runs on the computer with PrusaSlicer and network access
to the printer. It does not automate Prusa Connect browser sessions.

## Capabilities stay separate

| Behavior                 | Methods                     | Effects                                                                   |
| ------------------------ | --------------------------- | ------------------------------------------------------------------------- |
| `@mgreten/prusaslicer`   | `inspect`, `prepare`        | Inspect the slicer and prepare local output artifacts.                    |
| `@mgreten/prusa-printer` | `status`, `upload`, `start` | Inspect a printer, upload without starting, or start one reviewed upload. |

PrusaSlicer 3.0 beta1's local MCP provides inspection, project, settings and
slicing operations. Its inspected source registry has no printer upload/start
tool. CLI preparation and PrusaLink transport therefore have separate contracts.
No method exposes arbitrary shell arguments, raw G-code commands or unrestricted
MCP calls. Printables publishing is outside this package.

## Slicer configuration

Configure `@mgreten/prusaslicer` on the slicing host. Install the complete
PrusaResearch preset bundle through PrusaSlicer first; individual material files
do not include their inherited printer and print settings. V1 pins
`expectedVersion` to `3.0.0-beta1` and rejects another executable version.

Example global arguments on an Apple Silicon Mac, using a private output folder:

```yaml
executable: /Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer
expectedVersion: 3.0.0-beta1
outputDirectory: /Users/operator/PrusaJobs
timeoutMs: 120000
```

`inspect` with `includeMcp: false` checks the executable without contacting the
running GUI. To inspect MCP too, configure `mcp.endpoint` as a numeric loopback
HTTP `/mcp` URL and `mcp.token` as an environment-variable reference, a local
token-file path, or an explicit Keychain service/account. Keep authentication
enabled. `inspect` permits only `get_state`, `list_presets` and `get_config`; it
never changes an open GUI project. CLI preparation does not require MCP.

`prepare` requires `sourcePath`, `trustedLocalStl: true`, all four exact profile
names (`printerProfile`, `printProfile`, `toolPrintProfile`, `materialProfile`),
`expectedPresetVersion`, `nozzleDiameter`, `highFlow`, `filamentType` and
`expectedBoundsMm`. Bounds describe the transformed STL, including tessellation
rounding, rather than nominal CAD dimensions. Optional `scale` and XYZ
`rotationDegrees` default to 1 and `[0, 0, 0]`. Example bounded settings:

```yaml
settings:
  layerHeight: 0.2
  perimeters: 3
  infillPercent: 20
  infillPattern: gyroid
  supports: none
```

Preparation runs the executable directly with validated argument arrays and a
restricted environment, never a shell. It exports and validates the resolved 3MF
configuration before slicing, checks the G-code configuration against it, and
writes hashes, estimates and a geometry projection into a unique job directory.
The projection is not a layer/toolpath preview; review the project and G-code in
PrusaSlicer before upload.

## Printer configuration

Configure `@mgreten/prusa-printer` with:

- `endpoint`: the printer's HTTP or HTTPS origin, with a trailing slash and no
  credentials, path, query or fragment. HTTP API keys are not encrypted on the
  network; use only a trusted isolated LAN or a properly configured HTTPS route.
- `apiKeyEnv`: the name of a process environment variable containing its
  PrusaLink API key. Supply the value through your existing secret mechanism,
  never a committed file, behavior input, command-line argument or log.
- `expectedSerial`: the printer serial verified during setup, not its friendly
  display name.
- `printerProfile`, `nozzleDiameter`, `highFlow`: the profile and hardware you
  have verified. PrusaLink's nozzle diameter is checked; high-flow hardware and
  profile suitability still require operator verification.
- `timeoutMs`: per-request timeout, default 30 seconds.

Attempt records and locks use the fixed per-user root
`~/.local/state/swamp-prusa`, keyed by printer serial. Behavior definitions
cannot override it. Keep this directory persistent; do not run a second
execution host or another OS account to bypass outstanding attempts.

V1 supports `X-Api-Key` authentication and the native `upload-by-put`
capability. It does not implement Digest authentication, legacy OctoPrint
uploads or cloud API fallbacks. Inspect with `status` before attempting an
upload; absent required identity, nozzle, storage or capability fields cause a
failure rather than a guess.

## Review before upload, confirm before start

1. Run slicer preparation against a trusted STL and installed, reviewed
   profiles. Inspect the resulting project, G-code and previews. Local profiles
   can contain startup/end G-code; this is a trusted-local-input tool, not an
   untrusted-file sandbox or G-code safety certifier.
2. Call printer `status` to verify identity, nozzle, storage and state.
3. Call `upload` with `manifestPath`, the reviewed `expectedGcodeSha256`, a new
   `attemptId`, and an exact storage path returned by the printer, such as
   `/usb`. The attempt ID permits letters, numbers, underscores and hyphens. The
   upload name includes the content hash and attempt ID. No overwrite or
   automatic start is requested. The extension downloads the remote file and
   checks its full SHA-256 before marking it uploaded. A printer without raw
   file-download support cannot satisfy this verification contract.
4. Call `start` for that attempt with the same hash, `expectedSerial`,
   `loadedMaterialProfile` exactly matching the prepared manifest, `bedClear`
   set to `true`, and a fresh `confirmedAt` ISO timestamp. Confirmation expires
   after ten minutes and is consumed by this start; another attempt needs a
   later confirmation. Only `IDLE`/`READY` with no reported job is accepted. The
   supported material families are PLA, PETG, ABS, ASA and TPU; matching the
   family does not establish suitability for your printer or part.
5. Call `status` with the attempt ID to inspect printer telemetry, the actual
   job and remote-file verification. A successful start response means the
   printer accepted the request, not that the first layer adhered or the part
   finished.

Authorization comes from the caller and operator. A timestamp or boolean is not
proof of human approval; the calling agent must obtain the user's authorization
for the reviewed artifact and actual bed/material state. Never reuse a previous
job's confirmation. Do not leave a new print unattended based on API status.

## Unknown outcomes never trigger a retry

The extension takes a filesystem lock per printer serial and records the attempt
before sending either upload or start, syncing the file and containing directory
before dispatch. Unsupported directory synchronization fails closed. A
failed/ambiguous send leaves `upload_pending` or `start_pending` on disk. These
phases block all further mutations for that printer, including requests with a
different attempt ID. `status` remains read-only and never resends a request.
`start_accepted` cannot be started again with the same attempt ID.

After an ambiguous result or process crash, inspect `status`, the printer's
native controls and the attempt files under `~/.local/state/swamp-prusa` before
any manual recovery. Preserve the records as evidence. A lock may remain after a
process crash; do not automatically delete it or rewrite a pending record to
make an action eligible. This package deliberately provides no automatic
pending-attempt recovery or reprint method. Other OS accounts, hosts and native
printer controls are outside this lock boundary. This is not a hardware
interlock or emergency-stop system.

## Development and validation

Run the package tests with the repository's Deno runtime:

```sh
deno test -A --no-lock packages/prusa
deno check --no-lock packages/prusa/prusaslicer.ts packages/prusa/prusa_printer.ts
```

Tests exercise public behavior methods using temporary local artifacts and
controlled transports. They cover target/profile/hash mismatches, stale or
incorrect confirmations, concurrent sends and a lost start response. These tests
do not establish a particular printer firmware's API compatibility or print
quality. Validate the exact installed slicer and printer separately before use.

Interfaces:
[PrusaSlicer beta1](https://github.com/prusa3d/PrusaSlicer/releases/tag/version_3.0.0-beta1),
[PrusaLink API](https://github.com/prusa3d/Prusa-Link-Web/blob/a67f306bc878009be0e27864a01a1837e5c4cf06/spec/openapi.yaml),
and
[official client's API-key/Digest alternatives](https://github.com/prusa3d/PrusaSlicer/blob/version_3.0.0-beta1/src/slic3r-shared/src/Slic3r/Biz/PrintHost/PrintHostPrusaLink.cpp).
The specification declares Digest; API-key support is a target-specific contract
that must be verified on your firmware before use.
