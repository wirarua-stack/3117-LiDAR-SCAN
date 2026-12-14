# 3117 Processing — single-owner prototype

Reconstructs colored PLY and XYZ from **sampled iPad depth frames + RGB + camera intrinsics/poses**. Reconstruction runs on the computer/server, not in Safari. Requires Node.js 24; uses only built-in modules. It is not a deployed cloud service, a multi-user SaaS, or a drift-corrected reconstruction engine.

## Run on the owner's Windows computer

From the repository root in PowerShell:

For the selected Windows-first setup, the local bootstrap creates a random owner key once in the ignored `processing-data/owner-key.txt` and reuses it. Keep this directory private to the owner; it contains both credentials and site scans. It does not print the key or open a firewall port:

```powershell
node processing/local.mjs
```

To check the existing local service without revealing its key:

```powershell
node processing/local.mjs --check
```

Alternatively, an administrator can supply their own environment-managed key and data path:

```powershell
$env:PROCESSING_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:PROCESSING_DATA = Join-Path (Get-Location) 'processing-data'
node processing/server.mjs
```

Save the generated key in your password manager and transfer it privately to the iPad settings; do not paste it into chat, issues, source code or logs. Reuse the same key after restarting. It is held in the environment above, not printed by the server. The iPad stores its key in Keychain.

The server binds **127.0.0.1:8787 only**. Local tests work without internet. For iPad use, the administrator must supply a real HTTPS origin with a trusted certificate and reverse-proxy it to this loopback port. Preserve Authorization and Content-Length, allow `application/x-ndjson`, a 64 MiB body and a 180-second upload timeout; do not redirect API requests. Keep the backend port private. Do not disable Apple's transport security or certificate checks. A static website URL cannot replace this backend.

When connecting to a computer on the same network, allow the iPad app's Local Network permission. The native target includes the [usage explanation required by Apple](https://developer.apple.com/documentation/bundleresources/information-property-list/nslocalnetworkusagedescription); no Bonjour discovery or broad transport-security exception is enabled.

No tunnel, domain, cloud machine, firewall change, subscription or public deployment has been created. The owner selected their Windows computer for the first trial on 2026-12-15. The computer must stay powered on and reachable for processing. For continuous service configure supervised startup and private backups with the administrator; the commands above are foreground-only. A separately launched hidden local helper is still not a Windows service and does not automatically restart after reboot.

## API

Every route requires `Authorization: Bearer <owner-key>`:

| Request | Meaning |
| --- | --- |
| `GET /health` | Authenticated health/version check |
| `PUT /v1/jobs/<UUID>` | Upload a complete NDJSON capture; response 202, or 200 for an identical retry |
| `GET /v1/jobs/<UUID>` | `queued`, `processing`, `done` or `failed`, point count and bounded error text |
| `GET /v1/jobs/<UUID>/result.ply` | Download colored points once done |
| `GET /v1/jobs/<UUID>/result.xyz` | Download XYZ coordinates once done |

Uploads require Content-Type `application/x-ndjson`, Content-Length, and no Content-Encoding. The iPad chooses a stable UUID per capture. Re-uploading identical bytes returns the existing job; different bytes with the same ID are rejected with 409. A lost upload acknowledgment can therefore be retried safely. Once the iPad has a receipt it polls/downloads rather than resending. Receipts bind the job to its configured server origin.

## Input and reconstruction

The first NDJSON line is:

```json
{"version":1,"kind":"3117-depth-frames","units":"metres","coordinates":"ARKit-Y-up"}
```

Each subsequent line is a Codable `DepthFrameSample` containing `fx`, `fy`, `cx`, `cy`, `cameraToWorld.values` (16 column-major numbers), and `pixels`. Each pixel contains `x`, `y`, `depth`, `confidence` and `color` with integer `r`, `g`, `b` channels. Intrinsics are already scaled to the depth-map resolution. These are sampled depth/color observations, **not full camera videos, raw laser returns or complete depth maps**.

The worker backprojects camera points as `((x-cx)*depth/fx, -(y-cy)*depth/fy, -depth)` then applies the camera-to-world transform. Confidence must equal 2 and depth must be 0.2–5 m. Points are accumulated in a 2 cm floor-indexed voxel grid, averaging position and RGB with capped history weight. Outputs are in metres, local Y-up coordinates, without georeferencing. Point count is reported in the PLY header and job result.

This does not implement loop closure, ICP/TSDF fusion, pose correction, dynamic-object removal, automatic BIM/Revit generation or a measurement accuracy guarantee. A 2 cm voxel is a downsampling choice, not an accuracy claim. If tracking is lost or geometry drifts, start a new small-area capture. Depth/RGB registration still requires hardware testing.

## Limits, persistence and privacy

- 64 MiB per upload, 300 frames, 4,096 samples/frame, 600,000 total samples and 200,000 output voxels. Exceeding reconstruction limits fails the job instead of silently truncating output.
- At most two concurrent uploads, one processing worker, a bounded queue and 20 retained UUID folders. Full storage/queue rejects new work; it does not delete old scans. Reserve disk for up to roughly 1.5 GiB plus temporary upload/output overhead and backups.
- The service is **single-owner**. Anyone with its bearer key can access all jobs whose IDs they know. It has no per-user authorization, encryption at rest, automatic expiry or deletion API. Use only for a trusted owner/team behind an appropriately secured endpoint.
- Accepted source frames and final results remain on disk. Temporary partial or duplicate upload files are cleaned up; original accepted scans are not. Interrupted uploads may leave an empty/partial job folder requiring administrator inspection. A retained source without its job index cannot be overwritten by a retry.
- Job state is atomic. On restart, queued work and work previously marked processing are replayed from retained input. Missing/corrupt inputs become failed jobs; corrupt indexes are retained for administrator recovery. Do not edit state files while the service is active.
- The iPad retains source captures even after receiving results. Network failure does not erase them. Upload is foreground and whole-file retry, not resumable multipart/background transfer. Interrupted frame writes may need manual recovery; recovery of an entire AR tracking session is not provided.
- Select data-retention and deletion policy with the owner before real site capture. No existing project, scan, Git history or browser data was cleared in this change.

## Tests

```powershell
node --test processing/test.mjs
node --test browser/test.mjs
```

Tests use synthetic, explicitly generated depth samples and temporary directories. They cover geometry/color output, malformed/limited input, authentication, upload→worker→download, identical retries/conflicts, retained failures, capacity rejection and recovery after restart. They do not validate camera sensors, an HTTPS proxy, Apple signing or an installed iPad app.

Reference for the native file upload: [Apple URLSession upload from file](https://developer.apple.com/documentation/foundation/urlsession/upload(for:fromfile:delegate:)).
