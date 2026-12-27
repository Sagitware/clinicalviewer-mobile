# fig-dicom — setup

A React Native (Expo SDK 58) DICOM viewer that reads from the same Orthanc DICOMweb
server as the ClinicalView PACS web workstation, and can also open DICOM files stored
on the phone.

**Version 1.2.0** (`version` in `app.config.ts`; the About dialog shows it).

## What's new in 1.2.0

- **Compressed images:** JPEG Baseline and Extended (8-bit), JPEG Lossless, JPEG-LS,
  JPEG 2000 and RLE, plus Deflated and Big Endian files, decoded on the phone. Works for local
  files, the receiver, DIMSE retrieves, and DICOMweb servers that don't transcode. See
  "Compressed images" below.
- **Orientation letters** (R/L, A/P, S/I) at each edge of the stack viewer.
- **Share links:** "From a link" opens Dropbox and Google Drive share links, files and
  folders, signing in to the service for private ones (previously these failed with HTTP 401
  or imported a web page).
- **Saved measurements and annotations:** kept on the device per series and restored the
  next time the series is opened.
- **Connection test timeout:** Test connection gives up after 10 seconds, for DICOMweb and
  DIMSE servers.

## What it does

- Data location menu: Local studies, and any number of DICOMweb or traditional DICOM
  (C-FIND / C-GET) servers. A built-in receiver (C-STORE SCP) stores images sent to the phone.
- Study search (QIDO-RS or C-FIND) by patient name, newest first, with modality badges.
- Series list per study with a thumbnail of each series' middle image; tap a series to open it.
- Stack viewer: slices sorted along the slice normal (ImagePositionPatient /
  ImageOrientationPatient), falling back to InstanceNumber. Multi-frame instances are
  expanded into slices.
- GPU window/level: 16-bit pixels are uploaded once and windowed in a Skia shader,
  so dragging W/L runs at display refresh rate on the UI thread.
- Gestures: one-finger drag does the selected tool (Window, Pan, Scroll), pinch zooms
  and pans in every tool, double-tap fits the image.
- Slice slider, cine (12 fps), invert, smoothing toggle, and one **W/L** button whose menu holds reset and the CT presets
  (soft tissue, lung, bone, brain, angio, liver).
- Overlay: patient, date, modality, series, image number, W/L, zoom, and patient orientation
  letters (R/L, A/P, S/I) at each edge, from ImageOrientationPatient.
- Measurements and annotations (top-right menu): length, angle, ellipse ROI, arrow with label.
  They are saved on the device per series (keyed by SOP Instance UID and frame) and come back
  the next time that series is opened, from Local studies or any server.
- MPR (the **MPR** button under the slice slider): axial, coronal and sagittal views of a
  CT or MR stack, linked by a crosshair. Tap or drag in one view to move the other two;
  double-tap a view (or tap its name) to swap it with the main view, and double-tap the
  main view to bring axial back. Views follow radiological convention
  whatever the acquisition plane, with patient direction letters on each edge.
- Import from this device, Google Drive or Dropbox: individual files, whole folders
  (subfolders included) or `.zip` archives. Files are grouped by series.
- Uncompressed and compressed transfer syntaxes (JPEG, JPEG Lossless, JPEG-LS, JPEG 2000,
  RLE, Deflated, Big Endian), decoded in JavaScript so they also work in Expo Go.
- Prefetch of ±24 slices around the current one, LRU cache of 96 frames.

## Run it

Google Sign-In is a native module that Expo Go doesn't include, so the app now runs as
a **development build** (your own debug version of the app, with fast refresh like Expo Go).

```bash
npm install
cp .env.local.example .env.local      # Orthanc address, plus cloud keys if you want them

# Option A: build on your own machine (iOS needs a Mac with Xcode)
npx expo run:ios                      # or: npx expo run:android

# Option B: build in the cloud with EAS, no Mac needed
npm install -g eas-cli
eas build --profile development --platform ios     # or android
```

Install the development build on the phone once, then use `npx expo start` as before.
You only rebuild when native modules or `app.config.ts` change, not for code changes.

**Expo Go still works for everything except Google Drive and Dropbox.** Run
`npx expo start`, then press `s` to switch to Expo Go before scanning the QR code
(with `expo-dev-client` installed, the QR code targets the development build by
default). Study search, the viewer, server setup, and importing files or zips
from the device all work. The two cloud rows show "Needs a development build", and opening email attachments
in the app also needs a development build.

Phone and computer must be on the same Wi-Fi. Use the computer's LAN IP in the
server address. `localhost` on the phone means the phone itself.

Typecheck: `npm run typecheck`

## Orthanc requirements

1. DICOMweb plugin enabled (`/dicom-web` root).
2. Orthanc must listen on the network, not only loopback:

   ```json
   { "RemoteAccessAllowed": true }
   ```

   If authentication is on, enter the username and password when adding the server.
   CORS is not involved: native apps are not subject to it.
3. **Compressed studies:** the app first asks for each frame as Explicit VR Little Endian
   (`transfer-syntax=1.2.840.10008.1.2.1`), so a server that transcodes (Orthanc does)
   does the work. If the server refuses, the frame is fetched as stored and decoded on
   the phone (see "Compressed images" below).

## Traditional DICOM servers (C-FIND / C-GET)

Choose **DICOM (DIMSE)** when adding a server, then enter the host, port, the server's AE
title, and this device's AE title (default `FIGDICOM`).

- **Search** uses C-FIND at the Study Root level; the list stops at 50 studies (C-CANCEL).
- **Opening a series** uses C-GET: the PACS sends the images back on the same connection,
  so it never needs to connect to the phone. The whole series is held in memory and is not
  saved to Local studies.
- **On the PACS:** register this device's AE title and allow it C-FIND and C-GET. For
  Orthanc, either add it to `DicomModalities` or set `"DicomAlwaysAllowFind": true` and
  `"DicomAlwaysAllowGet": true`.
- **Compressed images:** for every image class, uncompressed syntaxes are offered, then a
  separate presentation context per compressed syntax the app decodes (for the series'
  modality first, up to DICOM's limit of 128 contexts). The PACS can then send images as
  stored, without transcoding. Other formats (HTJ2K, video) still need the PACS to transcode.
- **Test connection** sends a C-ECHO and gives up after 10 seconds (DICOMweb servers get the
  same limit for their test search).
- C-MOVE (where the PACS pushes images to the device's receiver) is not supported yet.
- Needs a development build (it uses `react-native-tcp-socket`); it doesn't work in Expo Go.

AWS HealthImaging is not wired up on mobile yet. It returns HTJ2K frames, which need a
native decoder or a transcoding proxy (see "Next steps").

## Cloud import setup

Both providers are optional. If a key is missing, that provider shows as "Not set up
in this build" and everything else works. After changing these values, rebuild the
development build, because they feed into native configuration.

### Google Drive

1. In the [Google Cloud console](https://console.cloud.google.com/), create or pick a
   project and enable the **Google Drive API**.
2. Configure the **OAuth consent screen**. While it is in "Testing" status, add each
   tester's Google account as a test user (up to 100).
3. Create OAuth client IDs under *Credentials*:
   - **iOS**: bundle ID `com.sagitware.clinicalview.mobile`. Put its client ID in
     `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID`.
   - **Android**: package `com.sagitware.clinicalview.mobile` and the SHA-1 of your
     signing key (`eas credentials` shows it; local debug builds use the debug keystore).
   - **Web application**: put its client ID in `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`.
     Android sign-in uses it even though there's no web app.

The app asks only for `drive.readonly`. Google classes that as a restricted scope:
publishing to the public requires Google's app verification and a security assessment.
Testing mode and internal Workspace apps don't need it.

### Dropbox

1. In the [Dropbox App Console](https://www.dropbox.com/developers/apps), create an app
   with **Scoped access** and **Full Dropbox** (or **App folder** if you want to limit it
   to one folder).
2. Under *Permissions*, tick `files.metadata.read` and `files.content.read`, then submit.
   Also tick `sharing.read` to open **private** Dropbox share links from "From a link"
   (asked for only when such a link is used; without it, Dropbox shows an invalid-scope
   error at sign-in for that link, and everything else keeps working).
3. Under *Settings*, add the redirect URI `clinicalview://oauth/dropbox`.
4. Put the **App key** in `EXPO_PUBLIC_DROPBOX_APP_KEY`. No secret goes in the app;
   sign-in uses PKCE.

While the app is in development status, up to 500 Dropbox users can connect. Apply for
production status before a wider rollout.

### How importing works

- Ticking a folder imports everything inside it, including subfolders. Inside a folder,
  "Import this folder" does the same without ticking anything.
- Files with obviously non-DICOM extensions (images, PDFs, documents) are skipped
  before download. Everything else, including files without an extension, is tried.
- `.zip` archives are expanded in memory. `__MACOSX` entries and `DICOMDIR` are ignored.
- Before downloading, the app shows the file count and total size. Imports are capped at
  5,000 files and about 1.2 GB, since everything is held in memory.
- Downloads run four at a time and can be stopped.

### Importing from a link

"From a link" takes a direct link to a DICOM file or `.zip`, or a share link:

| Link | What happens |
| --- | --- |
| Dropbox, anyone with the link | Downloaded directly (`dl=1`); a folder arrives as a zip |
| Dropbox, only invited people | Signs in to Dropbox, then downloads with your access (needs `sharing.read`, above) |
| Google Drive file, anyone with the link | Downloaded directly |
| Google Drive file, restricted | Signs in to Google, then downloads through the Drive API |
| Google Drive folder | Always signs in to Google (Drive has no public folder download), then imports it like a Connected storage folder |
| Other sites | Downloaded as is; links that need a sign-in or open a web page are refused with the reason |

Private links need a build with that service's keys (see above); Expo Go can only open
public links. Google Docs, Sheets and Slides links are refused. The same 1 GB limit applies.

Google Drive and Dropbox also appear inside the system file picker ("Files on this
device") when their apps are installed. That path needs no keys but can't pick folders.

### PHI and cloud storage

- Downloads go straight to memory, then are saved to the on-device Library (see PHI handling).
- Google tokens are managed by the Google Sign-In SDK, which remembers the account.
  Dropbox tokens are short-lived and held in memory only, so Dropbox asks you to sign in
  again after the app restarts.
- Storing patient images in Google Drive or Dropbox is a HIPAA question for the account
  owner. Google Workspace and Dropbox business plans offer business associate
  agreements; personal accounts do not.

## Opening email attachments

fig-dicom registers itself for `.dcm`, `.dicom`, `.dic` and `.zip` files, so it shows
up when someone opens an attachment:

- **iOS Mail, Outlook, Gmail for iOS:** tap the attachment, tap the share button, then
  choose fig-dicom in the app row (or "Open in…" in some apps).
- **Gmail and other Android mail apps:** tap the attachment and pick fig-dicom. If the
  mail app labels the file as generic binary, fig-dicom still appears, because it
  also accepts `application/octet-stream`.
- The app opens straight to the series list for that file. Zips with whole series work.

Notes:

- This needs a development or release build. Expo Go can't register file types.
- iOS gives the app a private copy of the attachment in its Inbox folder. The app reads it
  into memory and deletes the copy immediately. Android passes a content URI, which the
  app reads directly without making a copy.
- DICOM files without an extension (e.g. `IM0001`) aren't recognised by the mail app.
  Ask senders to zip the folder, which also keeps a series together in one attachment.
- Android's automatic backup is turned off (`allowBackup: false`) so no app data ends up
  in Google Drive backups.
- Ordinary email is not an approved channel for PHI in most organizations. Use
  encrypted email or your organization's secure messaging, and prefer de-identified
  data for testing.

## Project layout

```
App.tsx                         view-state navigation (same model as the web app)
src/lib/dicomClient.ts          all network access: QIDO-RS, metadata, frames, multipart parsing
src/lib/dicomJson.ts            DICOM JSON tag helpers
src/lib/pixels.ts               pixel decoding: signed/unsigned 8/16-bit, MONOCHROME1/2, RGB, YBR_FULL
src/lib/skiaFrames.ts           GPU upload + the window/level shader
src/lib/frameCache.ts           LRU cache and prefetch queue
src/lib/volume.ts               MPR: stack geometry checks, volume loading, reslicing, view orientation
src/lib/measure.ts              measurement and annotation maths
src/lib/sources.ts              SliceSource for DICOMweb series, and the shared import path for files
src/lib/archive.ts              in-memory zip expansion
src/lib/localDb.ts              SQLite library of imported files
src/lib/cloud/googleDrive.ts    Google Drive provider (Google Sign-In + Drive API v3)
src/lib/cloud/dropbox.ts        Dropbox provider (OAuth PKCE + Dropbox API v2)
src/lib/cloud/importer.ts       folder scan, size check, parallel download
src/lib/incomingFiles.ts        files opened from Mail, Gmail, Files ("Open in fig-dicom")
src/lib/settings.ts             server list and last location, in the device keychain
src/components/DicomViewport.tsx Skia canvas and gestures
src/components/MprPane.tsx      one MPR view: its cut, reference lines and gestures
src/screens/*                   Studies, Series, Viewer, MPR, Servers, Import, Cloud browser
```

## How rendering works

Stored values are shifted by the frame minimum into 0..65535 and split into two
8-bit planes (high byte, low byte). Each plane is an `Alpha_8` Skia image. Alpha is
never colour-managed, so the bytes reach the shader unchanged on wide-gamut screens.
The shader rebuilds the integer, interpolates in value space when Smooth is on (so
edges are correct at any zoom), applies rescale slope/intercept and the DICOM linear
VOI function, and inverts for MONOCHROME1. Window, level, invert, zoom and pan are
Reanimated shared values, so gestures never cross the JS bridge.

## PHI handling

- Imported DICOM files (device, cloud, open-in) are saved to the app's document
  folder (`library/`), indexed by a local SQLite database (`clinicalview.db`, via
  `expo-sqlite`), so they can be reopened offline from **Library**. They are protected only by the OS app sandbox and device encryption,
  not separately encrypted. Long-press a study in Library to delete it, or use
  **Clear all**. Studies loaded from the DICOMweb server are not stored.
- Frames being viewed live in memory and are dropped when you leave the viewer.
- Files chosen from this device are copied to the cache by the system picker; the
  app reads them into memory and deletes those copies immediately.
- Measurements and arrow labels are saved in the same SQLite database, for server
  studies too. Deleting a stored study, or Clear all, removes the ones on those studies.
- Server addresses and credentials are persisted separately, in the iOS Keychain or
  Android Keystore via `expo-secure-store`.

## Compressed images

Decoded on the phone, in JavaScript (Hermes has no WebAssembly), for local files, files
received by the receiver, DIMSE retrieves, and DICOMweb frames the server won't transcode:

| Transfer syntax | UID | Decoder |
| --- | --- | --- |
| Implicit / Explicit VR Little Endian | 1.2.840.10008.1.2, .1.2.1 | none needed |
| Deflated Explicit VR Little Endian | 1.2.840.10008.1.2.1.99 | fflate |
| Explicit VR Big Endian | 1.2.840.10008.1.2.2 | byte swap |
| JPEG Baseline / Extended (8-bit) | .1.2.4.50, .1.2.4.51 | jpeg-js |
| JPEG Lossless (all predictors, 2–16 bit) | .1.2.4.57, .1.2.4.70 | jpeg-lossless-decoder-js (predictor 7 patched) |
| JPEG-LS Lossless / Near-lossless | .1.2.4.80, .1.2.4.81 | `src/lib/codecs/jpegls.ts` |
| JPEG 2000 Lossless / lossy | .1.2.4.90, .1.2.4.91 | pdf.js `JpxImage` via the jpeg2000 package, vendored in `src/lib/codecs/jpx` with a full-precision output mode |
| RLE Lossless | .1.2.5 | `src/lib/codecs/rle.ts` |

Not decoded: 12-bit JPEG Extended, HTJ2K (.1.2.4.201–203), JPEG XL, MPEG/H.264 video, and
JPEG-LS palette (mapping table) images. They are skipped with the format named.

Decoding runs on the JS thread, frame by frame as slices are shown. Lossless JPEG and
JPEG-LS are quick; JPEG 2000 is the slowest, so big JPEG 2000 series scroll more slowly
the first time through.

## Known limits

- Palette colour, 32-bit and 1-bit images are not rendered.
- Pixel aspect ratio is assumed square in the stack viewer. Measurements and annotations
  are saved on this device only (not sent to the server or the web workstation), and are
  not available in MPR.
- MPR needs a grayscale series whose slices are parallel, evenly spaced, stacked straight
  and share one size and one set of rescale values. Tilted-gantry CT, series with missing
  slices, multi-frame instances and PET series with per-slice rescale are refused with the
  reason. The views are cut along the acquisition's own axes (no oblique planes), and the
  whole series is loaded into memory first: two bytes per voxel, up to about 256 MB, above
  which each slice is averaged down by a whole factor (the screen says when).
- HTTP to a server on the local network works in development builds on both platforms
  (iOS has a local-networking exception in `app.config.ts`; Android debug builds allow
  cleartext). Release builds on Android block HTTP, and any server reached over the
  internet should use HTTPS anyway, so put Orthanc behind HTTPS before shipping.

## Next steps worth discussing

- Cognito sign-in (react-native-app-auth or expo-auth-session) to match Phase 9 RBAC.
- Read-only display of annotations saved by the web workstation.
- HTJ2K for AWS HealthImaging, and faster JPEG 2000: a native decoder module (OpenJPEG /
  OpenJPH), or ask Orthanc / a small proxy to transcode, which keeps the app unchanged.
- Oblique MPR planes, measurements in MPR, and MIP / slab thickness.
