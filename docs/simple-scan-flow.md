# Simple scan → processing → point cloud

Scope agreed on 2026-12-15: simplify the product, **preserving old code and all scans**. No data reset or destructive migration is authorized. Development is isolated in `codex/simple-scan-processing`; the original `main` remains intact until a later integration decision.

## User workflow

1. Administrator configures the owner's HTTPS processing endpoint and access key once. An installed, signed native app and LiDAR-capable iPad are required.
2. User taps **เริ่มสแกน** and walks slowly around a small static area. The view shows saved frame count and tracking feedback; the device records sampled depth/RGB and camera calibration/pose to its private outbox, not to an in-memory scan array.
3. User taps **จบและส่งประมวลผล**. Recording closes before upload. This action sends the retained capture to the configured endpoint; the UI names its purpose. No arbitrary external provider is selected automatically.
4. The server reconstructs a colored point cloud. The app shows queued/processing state and downloads PLY and XYZ when ready. The user can share those files, including opening PLY in the existing browser viewer (currently geometry only, not RGB).
5. If connectivity fails or the app is suspended, the user opens the retained scan and taps **ส่ง / รับผล / ลองอีกครั้ง**. A receipt resumes result retrieval. A retry before receipt creation uses the same ID and immutable input. No old file is deleted or replaced.

**เก็บไว้ก่อน / กลับ** retains completed frame data on iPad without sending. The main screen provides a source-file backup share action. Old projects and advanced local mesh tools remain accessible through **งานเดิม / เครื่องมือเพิ่มเติม**; their storage is unchanged. New remote results are shared as files, not automatically imported into the old project library or rendered in the simple home screen.

## Implementation boundary

- Simple mode samples every eighth depth pixel at up to 2 frames/second during normal tracking, serializes at most one frame at a time off the main actor and synchronizes it to file. It stops at 300 frames, 600,000 samples or the file-size cap. This is about 2.5 minutes of fully accepted frames, not a timer guarantee.
- Simple mode skips native mesh reconstruction/ingestion and on-device voxel fusion. The retained legacy mode still supports both. Actual ARKit sampling is shared.
- Native requests require HTTPS with standard certificate validation and reject redirects. Credentials are stored in Keychain, never in capture files or receipts. Endpoints and access keys are configured by the administrator, not fetched from scan content.
- [Processing service](../processing/README.md) is a Node.js single-owner implementation. Following the owner's Windows-first choice, a hidden local helper was started on 2026-12-15 and passed an authenticated health check on `127.0.0.1:8787`. It is not yet reachable from the user's iPad. It is not an auto-start Windows service; no firewall rule, TLS endpoint or public exposure was created.
- There is no new App Store/TestFlight installation link or signed IPA. Existing compilation workflows remain unsigned. Offloading processing does not eliminate Apple's native-app signing requirement.
- The initial deliverable is **colored PLY + XYZ**, not an automatically completed Revit model. BIM remains a later stage. No Polycam-equivalent accuracy or production-readiness claim is made.

## Physical acceptance before real work

1. Sign/install this branch on a supported iPad. Set up an owner-approved HTTPS endpoint. Verify wrong keys, invalid URLs and redirects fail without leaking the key or scan to another origin.
2. Scan a measured corner with color targets for 30–60 seconds. Check orientation, camera motion, color alignment and metric scale in independent viewing software.
3. Finish and send, wait for processing, share PLY/XYZ and confirm both contain the expected points. Record error versus a tape/laser reference; do not infer accuracy from voxel size.
4. Disconnect Wi-Fi during upload and during polling. Restore connectivity and retry; ensure one job and one retained original. Quit/relaunch the app after upload and retrieve the same job from its receipt.
5. Try save-for-later, limited tracking, backgrounding, warming, memory pressure, full outbox/server capacity and server restart. Confirm explicit errors and retained data. Test partial-frame crash recovery separately; it is not guaranteed.
6. Reopen legacy projects and export them to confirm no regression or data migration. No test should delete the owner's real scans.

The owner selected their Windows computer for the first trial. The local bootstrap is available at `processing/local.mjs`; the remaining deployment gate is a trusted HTTPS connection from iPad to that computer and a signed native app. No paid service or public network exposure is authorized by this selection. Before public or multi-user use, add per-user authorization, deployment hardening, managed backups, retention controls and operational monitoring.
