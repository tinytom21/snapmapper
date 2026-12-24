# snapmapper

A cross-platform replacement for [GeoSetter](https://geosetter.de/en/main-en/): put photos on a
map, place them by hand, write GPS into the files. Targets Android phone/tablet **and** any PC.

Source camera is a **Sony A6400** (no GPS receiver, so location is applied after the fact).

## Current state

**Phase 0 complete. All four questions answered against 7 real ILCE-6400 JPEGs.** Results and
reasoning are in `spike/README.md`.

- **The backend is confirmed: keep ExifTool-WASM.** Q1 passes — correct GPS, MakerNotes functionally
  intact, verified with a separate native ExifTool 13.59.
- `packages/core` is **tested and passing** (53 tests).
- The spike needed three upstream fixes before it would run at all — see the gotchas below.
- **NEVER hand `writeMetadata` a `File` or `Blob`. Read it to a `Uint8Array` first.** zeroperl reads
  Blob-backed files with `await blob.slice(...).arrayBuffer()` **once per read syscall** — thousands of
  allocations for one photo. Measured on a phone with the same 5.4MB file: **1.11 s with a `Uint8Array`,
  ~76 s with the `File`** (~69×). Desktop hides it completely, which is how it went unnoticed for most of
  Phase 0 and produced a confident but wrong "Android is not viable" conclusion. `fd_write` rejects Blobs
  outright, so this is purely about reading the input.
- **Q3 cost, with bytes passed correctly:** desktop ~2 s per 5–7MB JPEG; phone **1.11 s** for 5.4MB.
  Comfortable at the real session size of 10–50 photos.
- **Q6 — splice, don't send the photograph.** Metadata is only ~2% of an A6400 JPEG. Give ExifTool a stub
  of the headers, let it do all the EXIF and MakerNote work unchanged, then splice its output onto the
  original scan data with a byte copy. **184 checks, zero failures** — identical to Q1, same 0.11%
  offset-only MakerNotes drift. On the phone: **343 ms vs 1.11 s**, and **6.85 s for 20 photos**. Verified
  that the rewritten APP1 is byte-identical whether ExifTool sees 1.6% of the file or all of it, so the
  metadata rewrite does not depend on the body. Reference: `spike/src/splice-core.mjs`.
- **Q5: never use `piexifjs`.** It writes in 6 ms and corrupts the file — 116 MakerNote tags changed, 47
  tags dropped including `OffsetTime`, and ExifTool reporting `Possibly incorrect maker notes offsets`.
  The exiv2 failure mode exactly. A casual check passes, which is what makes it dangerous.
- **Both platforms are viable on one backend.** The remaining Phase 0 item is the shell choice, which
  needs the SAF-to-removable-card test on real hardware.

**Phase 1 in progress — the desktop MVP runs.** `npm run dev`, then Chrome or Edge at
http://localhost:5173/ (see HANDOFF.md; `localhost` is required for a secure context).

- `packages/core` is complete for the MVP: `gps`, `time`, `jpeg` (the splice), `exif-tags`,
  `exiftool` (the write path), `exiftool-wasm`, `session` (staged edits + undo), `storage`,
  `gpx` (track parsing and time matching), `google-timeline`, `track-file` and `track-folder`
  (Timeline import and choosing a day's track), `place` (names into IPTC/XMP).
  **303 tests, `tsc` clean.**
- `packages/ui` is React 19 + MapLibre 5 on Vite 7, with a `FileStore` over the File System
  Access API. **176 tests** covering save orchestration, partial failure, QR scan scaling, the
  palette, the track line, the track-folder span cache and the crash backup.
  Thumbnails come from the camera's own embedded ~6KB JPEG, and shift-click selects a range.
  Placement is select-then-click on the map, and only that — see below.
- **One way in: open the folder, then choose photographs inside the app.** See the section below —
  `showOpenFilePicker` cannot reach a file's parent, so it could never say where copies or sidecars
  belong.

### One way in: open the folder, then choose inside the app

The entry flow was three buttons — JPEGs, raw, whole folder — and a follow-up question about where
to save. Reported as disjointed and confusing, and it was; the cause is one API fact.

**`showOpenFilePicker` cannot say where a file lives.** Verified against the live API: a
`FileSystemFileHandle` carries `createWritable`, `getFile` and `move`, and nothing else. There is no
`getParent()`, and `resolve()` exists only on *directory* handles. So a picked JPEG had nowhere to
put its copy and a picked ARW had no folder to put its sidecar beside — which is why the interface
had to ask for a folder *afterwards*, and why raw had to be a separate button that parked the pick
until it got one.

Writing beside originals needs a directory handle, and a directory handle comes only from
`showDirectoryPicker`. So the folder is the entry, and choosing which photographs happens inside the
application.

**That is affordable because listing is not reading.** Measured on 1000 entries:

| | 1000 files |
|---|---|
| enumerate names | **20 ms** |
| `getFile()` for size and date | 235 ms |
| ExifTool metadata | ~8 min desktop, ~50 min phone |

Opening a folder used to read every file in it, which is what `LARGE_FOLDER_THRESHOLD` and its
warning existed for. Now opening a folder reads *nothing*, the cost is attached to the selection
where the person can see it and change their mind, and the warning is gone along with the threshold.

`FolderChooser.tsx` is the picker, `folder-groups.ts` the arrangement:

- **Grouped by day, newest first**, from the file's own `modifiedAtMs`. That is the filesystem date,
  not EXIF — no metadata has been read yet, and reading it is the thing being avoided. On a card it
  is the capture time because that is what the camera wrote. It arranges the list and **nothing
  else**; the real EXIF date replaces it for every purpose that matters the moment a photograph is
  opened. A copied card carries one date on everything and lands in one group, which is degraded
  rather than wrong.
- **Every day but the newest starts closed, and closed days are unmounted.** A thousand rows is a
  thousand rows whether anybody reads them. Measured on a 900-file card: 15 groups, **60 rows in the
  DOM**, mounts in half a second.
- **The default selection is everything, or the newest day** above `COMFORTABLE_COUNT` (60 — about
  thirty seconds to read on a desktop, three minutes on a phone). Never nothing: a chooser that
  opens with a disabled button makes the user work before the interface does.
- **The cost is said before the button, not discovered after it** — "about 30 seconds to read",
  rounded, because the true figure spans six times between a desktop and a phone.

Two measured layout notes. The day heading is a **grid, not a wrapping flex row**: as a flex row it
came out **98px tall at 375px**, three wrapped lines times fifteen days, so the day and the link
share row one and the counts take row two — 69px, and predictable. And the global `label` rule
carries `margin: 0.5rem 0`, which was adding 16px to every heading; `.chooser-day-head label` sets
`margin: 0`.

**Note `.meta` rather than `.note` inside a row.** `findOverlaps` collects `label` and `.note`, so a
`.note` nested in a `label` reports as a parent overlapping its child — sixty phantoms on this
screen, which would drown a real one. Same styling, different name, honest answers.

#### The listing is batched, because a serial one looked like a dead button

Reported from a phone: a whole camera folder of 322 files, and *"nothing seemed to happen"*.

`listFolder` awaited `getFile()` **inside** the `entries()` iteration — two round trips per file,
serialised, stalling the iterator on each one. Invisible on a desktop; on Android's SAF, where a
round trip is dear, it is a long silent wait. Enumerate first, then fetch in batches of 32:
measured **81 ms against 14 ms on OPFS, a 5.8x difference**, where a round trip is as cheap as it
ever gets — the SAF gap is wider.

The deeper fault was that a slow step showed nothing at all, so there was no way to tell a long
wait from a broken button. Both listing calls now report progress. And an empty result says *why*:
a folder of `.MP4` files reads as empty here, and saying "no JPEG or raw files, video is not
supported yet" is the difference between a bug and an answer.

#### Raw thumbnails come out of the bytes too, because a raw file is a TIFF

On the user's mixed card, ExifTool was **27.3 s of a 156 s run — 483 ARW files at 56 ms each** —
and it existed only to serve them. It no longer runs at all for raw.

**This is a format-level change, not a Sony one**, and the distinction was the user's condition for
doing it. An EXIF block inside a JPEG *is* a complete TIFF document; a TIFF/EP raw file is that same
document as the whole file. Either way IFD0 links to IFD1 and IFD1 carries `0x0201` and `0x0202`.
So the existing walk works on both, and the entire change is one branch: if the file does not start
`FFD8`, read the TIFF at byte 0 instead of hunting for an APP1 segment. ARW, NEF, CR2, PEF and SRW
are all TIFF/EP. Anything that is not — a DNG keeping its thumbnail in IFD0 as uncompressed strips,
a CR3, which is not TIFF at all — finds no `0x0201`, declines, and falls back exactly as before.

**The obstacle was where the directories are, and it needed a design decision.** A JPEG packs them
into one segment at the front. A raw file does not: measured on a real ILCE-6400 ARW, **IFD0 is at
byte 8 and IFD1 at byte 122906**, with the 432KB full-size preview lying between them. So no
sensible first read reaches IFD1 — and a walk that answered only "nothing here" would teach the
window nothing, leaving it exactly where it was for ever. `ThumbnailLookup.needs` reports how far
the walk was reaching, which turns one failed read into the size of the read that works.

**Two windows, not one.** A shared window would drag every JPEG on a mixed card up to the raw size,
for photographs already answered in 80KB. `INITIAL_WINDOWS` starts raw at 48KB — deliberately *not*
the 144KB this camera wants, because that number is one camera's — which is enough to read IFD0 and
its link, and therefore enough to learn where IFD1 is. One wasted read per session, after which the
window is whatever that card actually requires.

Verified against **native ExifTool** on a real 24.9MB ARW — `npm run raw-thumb --workspace spike`:

```
  a 48KB head was not enough — it needs 123930
  located after 2 read(s), at a 144KB window: offset 123180, length 8053
  length matches ExifTool: 8053 against 8053
  those bytes are a whole JPEG, SOI to EOI
  byte-identical to native ExifTool
  identical again from a single 144KB read
```

`jpeg-thumbnail.ts` is now `embedded-thumbnail.ts`, since the name had become a lie.

**Not verifiable here: any other manufacturer.** There is one raw fixture on this machine and it is
a Sony. NEF, CR2, PEF and SRW are the same structure *by specification*, not by measurement — and
the guard is what makes that acceptable to ship: a slice is refused unless it runs `FFD8` to `FFD9`,
and anything declined falls back to ExifTool. The worst case for an untested format is the speed it
already had.

**The saving, measured on the phone afterwards:** 880 photographs from the mixed card, **0 by
ExifTool**, 881 reads, 120.6 ms each against 139.3 the run before. The card's own ARWs settled at an
80KB window, not the fixture's 144KB — a second camera layout on the very first real card, which is
what the per-card tuning is for. The felt gain is larger than the timing line: the 250 ms breather
after every ExifTool batch no longer fires, ~14 s on that run alone.

#### The feed follows the drawn order, not the folder listing

*"The thumbnail parsing seems to happen from oldest to newest, but the pictures are arranged in
days that are displayed newest first. This makes the loading seem artificially slow."* It is not
quite an illusion — the same work was being done furthest from the screen first.

A folder listing is alphabetical, and camera filenames count upwards, so a listing runs **oldest
first**. The chooser draws days **newest first**. The feed walked the listing, so its reach beyond
the open day went to the oldest photographs on the card — the furthest possible point from anywhere
anybody was looking. Open the second-newest day and nothing was ready, although the reading had
been going for a minute. `displayOrder` in `folder-groups.ts` supplies the drawn order instead:
days newest first, chronological within a day, because that is how the tiles are laid out and a day
should fill from the top down.

**The harness could not have caught it, and that is the part worth keeping.** `previewChooser`
generated its listing with `start - Math.floor(i / 60) * day`, so the newest day came *first* — the
reverse of a real card, and the one shape in which this bug does not exist. It now ascends with the
names.

Measured in a browser on a card-shaped listing of 300: the listing runs `DSC01000` to `DSC01299`,
and the feed now begins at `DSC01240` — the first frame of the newest day — and ends at
`DSC01059`. The open day of a 900-file card fills in **591 ms**.

**Not verifiable here: that the second day is ready sooner.** The fake store has no card latency,
so 300 files are read inside 1.4 s and every day is covered before any deadline worth measuring;
and closed days are unmounted, so what the feed reached is not in the DOM to count. On a real card
at ~130 ms a photograph the difference is the whole complaint.

#### Thumbnails are read out of the bytes, not out of ExifTool

*"I need a thumbnail in order to select the photos. I can't do it by filename."* Quite right.
`use-thumbnail-feed.ts` fills the grid in while the chooser is open, expanded days first.

The first version invoked ExifTool per photograph — ~45 ms each even batched, all of it on the main
thread, so a day of sixty was four seconds of stutter. `embedded-thumbnail.ts` does the same job by
**following two offsets**: the EXIF APP1 segment holds a whole TIFF, IFD0 links to IFD1, and IFD1's
tags `0x0201` and `0x0202` say where the thumbnail is and how long. Measured on real A6400 files,
**0.165 ms against ExifTool's 634 ms, and byte-identical on all seven fixtures** —
`npm run thumb --workspace spike`.

**This does not break the "never re-serialise EXIF yourself" rule**, and the distinction matters.
That rule exists because `piexifjs` and exiv2 corrupt Sony maker notes by *rewriting* IFDs they do
not understand. This only ever reads: it copies bytes out and never opens a file for writing. The
worst outcome is a wrong picture in a chooser, and even that is guarded — the slice is rejected
unless it starts `FFD8` and ends `FFD9`, and anything declined falls back to ExifTool.

Consequences worth keeping:

- **ExifTool is now reached only for what the walk declines** — originally all raw, now only
  formats that are not TIFF/EP (CR3, a DNG with strip thumbnails). Correctness from the fallback,
  speed from not needing it.
- **The interpreter is built on first need, and usually never.** It was created when the chooser
  opened, which is 24MB of WebAssembly and most of a second of blocked thread for a fallback that
  never fires. Measured before: the first picture took 646 ms to appear, essentially all boot.
  After: **`zeroperl.wasm` is never requested at all** for a folder of JPEGs.
- **The breather only applies when ExifTool actually ran.** Pausing 250 ms after a batch that cost
  a fraction of a millisecond would throw the whole gain away.
- **`THUMBNAIL_HEAD_BYTES` is the fallback ceiling; the usual read is `THUMBNAIL_LOCATE_BYTES`
  at 48KB.** Both far below the metadata path's 1MB. An EXIF APP1 cannot exceed
  65535 bytes by the format's own rules and is the first segment in every camera file tried here —
  measured on a real frame, 45034 bytes at offset 2. Eight times less I/O per photograph, which on
  a phone reading 2000 files off a card reader is the difference between 256MB and 2GB.

Measured in a browser on 322 files, all sixty of the open day: **548 ms to fill, 24 of 25 sampled
100 ms timers inside 150 ms** — against roughly four seconds and a solidly blocked thread before.

#### Awaiting a file access inside a loop, three times now

The fast path above shipped and **made no difference anyone could feel**, which is worth as much
space as the fast path itself.

`readThumbnails` read its header bytes in a serial `for` loop with an `await` in it. So removing a
~700 ms ExifTool call per batch of sixteen only replaced it with sixteen serialised card reads —
at the ~31 ms per file access measured on a real phone, about the same total. The gain was real and
entirely cancelled.

This is the **same fault as `listFolder` had**, in the same shape, found the same way, one commit
apart. Overlapped with `Promise.all`, a batch costs one round trip instead of sixteen: measured
against a store with 30 ms of simulated latency, **480 ms serial against 32 ms overlapped, 15x**.

The rule, since it has now cost three separate bugs: **never `await` a file access inside a loop.**
Collect what is needed, then `Promise.all` it in bounded batches. It is invisible on a desktop with
the files on an SSD and it is the whole cost on a phone reading a card.

#### On a phone, reads do not overlap — measured, from the device

The first real report settled several arguments at once. Two runs, 290 photographs from phone
storage and 640 from an SD card:

| | phone storage | SD card |
|---|---|---|
| reading | 148 ms each | 128 ms each |
| parsing | 0.01 ms each | 0.01 ms each |
| batch wall clock ÷ per-file cost | **15.3** | **16.0** |

That last row is the finding. It should be about **1** if a batch of sixteen overlapped; it came out
as *exactly the batch size* in both runs. **Chrome on Android serialises File System Access reads
below `Promise.all`**, so the concurrency fix that worked for `listFolder` buys nothing here, and no
amount of it ever will.

With overlap unavailable and parsing already free, the only lever left is **bytes and calls**:

- **The `File` from listing is kept and reused.** `listFolder` already calls `getFile()` on every
  entry for its size and date; a thumbnail read then called it again. That is a wasted round trip
  per photograph — about 31 ms each, measured while listing — across thousands of them.
- **48KB, not 128KB.** And the size is measured rather than guessed: on the seven A6400 fixtures
  **IFD1 sits at ~38.8KB and the thumbnail runs 39KB to 45KB**, because Sony's MakerNote fills the
  space between IFD0 and IFD1. The first attempt used a 16KB window, which cannot even *reach*
  IFD1 — all seven fixtures silently fell through to ExifTool and the fast path was simply off,
  which the spike caught only because it reports how many were read by hand.
- **`THUMBNAIL_LOCATE_BYTES` lives in core**, beside the parser, because the spike and the app
  drifted apart on exactly this number — the spike went on reporting a 16KB window after the app
  had moved.
- Anything past the window is fetched as an **exact range** via `readRange`, so a layout with a
  distant thumbnail costs a small second read rather than a bigger first one.

**Answered: the round trip.** See below.

#### A read costs 110 ms whatever it carries, so the head window is fitted to the camera

Two reports from a Galaxy S23 — its own JPEGs off internal storage, and an A6400 card through a
reader — settled the question the previous section left open:

| | reads per file | KB per call | **ms per call** | ms per file |
|---|---|---|---|---|
| phone storage | 1.75 | 50 | **107** | 187 |
| SD card | 1.17 | 43 | **113** | 133 |
| an earlier run at a 128KB window | 1.00 | 128 | **128** | 128 |

The middle column is the finding. **Tripling the bytes in a call costs about 15 ms; making a second
call costs about 110 ms.** So a read is charged per round trip, near enough.

Which means the previous fix pulled the wrong lever. Cutting the window from 128KB to 48KB saved
bytes and bought a *second* round trip for three quarters of the photographs on the phone — which
is why that device came out **slower on its own internal storage (187 ms) than on an SD card
(133 ms)**, a result that makes no sense until you count the calls.

48KB is right for an A6400, whose thumbnail ends by 45KB, and wrong for an S23, whose thumbnail is
itself about **53KB**. No fixed number suits both, and there was no way to know either from here.
So `thumbnail-window.ts` does not guess: the first batch measures where the thumbnails actually end
and every later batch reads that far in one go. `locateThumbnail` reports the end offset **exactly
even when the bytes are not there**, because the offsets live in the EXIF block rather than at the
thumbnail, so it converges after a single batch rather than creeping up.

- **It only ever grows, and only when something missed.** A card of two cameras would otherwise
  oscillate — shrink to fit the Sony, pay a second read on the next Samsung, repeat. The asymmetry
  decides it: an over-large window costs fifteen milliseconds and an under-large one a hundred and
  ten. Growing to fit a thumbnail that was *already inside* the window is pure loss, so that case
  changes nothing.
- **Capped at 256KB**, so one pathological file claiming a thumbnail halfway through a 25MB raw
  cannot drag every later read out with it. Past the cap the exact-range second read is right: one
  extra round trip on the few files that need it rather than on all of them.
- **The report says what it settled on** — `head window`, `second reads`, and a verdict line that
  names the window directly when reads per photograph exceed 1.2. Seeing that at the end of a run
  means the tuning did not converge, which is a different problem from a slow card.

Measured end-to-end on a synthetic 53KB-thumbnail JPEG: **16 reads for 8 photographs before tuning,
8 after**, with byte-identical thumbnails either way. The window is a performance choice and a test
pins that it cannot change the answer.

**Confirmed on the device.** The prediction was 1.75 reads to about 1.0, and 187 ms to roughly 120:

| | reads per file | ms per photograph | |
|---|---|---|---|
| phone storage, before | 1.75 | 187.0 | |
| phone storage, after | **1.03** | **98.6** | **1.90x** |
| SD card, before | 1.17 | 132.8 | |
| SD card, after | **1.01** | **115.0** | **1.15x** |

And the bytes are free, now beyond argument: the card run pulled **87.1MB where it had pulled
51.4MB** and took *less* time, at 114.4 ms per call against 113.2.

**The window starts at 80KB rather than 48KB**, because both devices tuned themselves to exactly
that — a Samsung thumbnail ending at 60KB, an A6400's at 51KB — and the reads that got them there
were the only second reads in either run, 8 of 311 and 6 of 1126. Beginning at the answer removes
the learning phase and costs nothing. `THUMBNAIL_LOCATE_BYTES` stays the floor in core: it is the
smallest window that can reach IFD1, and is what the spike and a bare `readThumbnails` use.

**Reads are now at the floor for this API, and serialisation is confirmed a third time.** Batch wall
clock ÷ per-file cost came out at **15.9 and 16.0** — the batch size exactly, again. Nothing about
how the reads are issued will improve on ~110 ms a file; only reading *fewer files* will.

**What was left, measured:** on the mixed card, ExifTool was **27.3 s of 156 s (17%)** — 483 ARW
files at 56 ms each. **Done since** — see "Raw thumbnails come out of the bytes too". The next run
read 880 photographs with ExifTool invoked zero times, at **120.6 ms each against 155.5** where this
started.

#### The timings are in the interface, because the slow machine is never this one

`diagnostics.ts`, reachable from the chooser's footer: one tap shows the report, a second copies it.

That is there because every performance question in this project has been answered on a desktop and
then been wrong on a phone — twice by the identical mistake. The report splits reading from parsing
from ExifTool, gives per-photograph figures that can be compared against the numbers written down
here, and ends with a **verdict line** naming whichever stage dominates. Reading at tens of
milliseconds per photograph means reads are being serialised somewhere; that is the sentence that
would have caught all three faults in one paste.

Plain text on purpose: it is pasted from a phone into a message, where anything needing a console
or a file is not going to happen.

**A worker is no longer needed for raw thumbnails** — they are read by hand now. It remains the fix
if ExifTool ever has to run in the background again, and the trap is unchanged: zeroperl fetches
`./zeroperl.wasm` relative to the *document*, which is why a Vite plugin serves it at the site root.

#### Superseded: thumbnails arrive in the background, and the main thread is the constraint

*"I need a thumbnail in order to select the photos. I can't do it by filename."* Quite right —
`DSC01234.JPG` says nothing about the frame. `use-thumbnail-feed.ts` fills the grid in while the
chooser is open, expanded days first.

**ExifTool-in-WASM runs on the main thread, and that shapes the whole design.** Measured: a
`setTimeout(0)` scheduled *before* a batch does not fire until after it — the thread is held solid
for **~700 ms per batch, at every batch size**, because the invocation dominates. Sixteen files
cost 45 ms each; four cost 163 ms each, for the same 700 ms wait. So a smaller batch buys no
responsiveness at all and costs four times the throughput.

Two consequences, both deliberate:

- **The feed never walks the whole folder.** Visible days plus `LOOKAHEAD` (32), then it idles and
  waits for another day to be opened. Prefetching a 322-file card is 21 batches and fifteen seconds
  of a barely usable interface, spent mostly on days nobody has looked at.
- **A 250 ms breather between batches**, so the taps queued during the block are actually
  processed. Measured over nine seconds of feeding: **20 of 30 sampled 100 ms timers ran within
  200 ms**, worst case 803 ms, and it settles once the open day is covered.

**The real fix is to move the interpreter into a worker**, and it is not done. Note the trap
waiting there: zeroperl fetches `./zeroperl.wasm` relative to the *document*, which is why
`vite-plugin-zeroperl.ts` serves it at the site root — inside a worker the base URL is the worker
script's, so that arrangement would need revisiting.

Two smaller things. `.shot` holds its size with `aspect-ratio` whether or not the picture has
arrived, so the grid cannot reflow under a finger already on its way down. And the tick box sits
*over* the picture with a white ring, because it has to be visible against a photograph of
anything.

#### A long step gets an overlay, not a line at the top

Reported from a phone listing 2000 files off a card reader — about a minute, and the banner saying
so was *"too subtle sitting at the top of the page"*. It was: it sits above the buttons you are
looking at. A step that blocks for a minute now gets a centred card over everything, with a
progress bar and a count, at a z-index above the conflict prompt. `previewWorking()` shows it
without a card in a reader.

What went with the split: `pickPhotos`, `adoptFolder`, `pickOutputFolder`, `restoreOutputFolder`,
`countFolder`, `LARGE_FOLDER_THRESHOLD`, `isFilePickerSupported`, the raw parking screen, and the
remembered output folder. The destination is derived from the open folder every time, so there is
nothing left to remember and nothing left to ask.


- `packages/shells` does not exist and **is not needed**: the app runs in Chrome/Edge on desktop and
  on Android. `browser-file-store.ts` is the only platform-specific file, behind `FileStore`.

### It installs as a PWA, so a phone needs no server

`public/manifest.webmanifest`, icons generated by `packages/ui/scripts/make-icons.mjs` (a
hand-rolled PNG encoder — the icon is two circles and a triangle, and a dependency to draw it
would be larger than the encoder), and a hand-written service worker in `sw-template.js` that
`vite-plugin-service-worker.ts` emits at the site root with the hashed asset names substituted in.
Registered only in a production build; in dev a cached shell in front of unbundled modules serves
stale files convincingly.

Verified with the server killed: the app boots offline. Three things in there are load-bearing and
each is pinned by a test:

- **`cache.match(request, { ignoreVary: true })`.** Vite serves `Vary: Origin`; `addAll` stores
  requests with no `Origin` header while the page's module-script request has one. Without it the
  match misses, falls to a dead network, and the app fails to boot offline — **the document loads
  and the JavaScript does not**, which looks like a broken build rather than a cache bug.
- **`zeroperl.wasm` is not precached.** 24MB at install time for someone who may only want the
  map. Cached on first fetch, in its own unversioned cache so an app update does not re-download
  it. Bump that cache name if the zeroperl dependency ever changes, or the old bytes are served
  forever.
- **No `skipWaiting()`.** A new version activates on the next launch, not mid-session; swapping
  assets under a running page is how staged edits that have not reached disk get lost.

**Map tiles cannot be cached from the service worker** — and now they do not need to be.
MapLibre fetches them inside a worker it creates from a `blob:` URL, and those requests never reach
it (measured: zero tile requests arriving). `maplibregl.addProtocol` runs handlers on the **main
thread**, which is the way through; see `offline-tiles.ts`.

The remaining gap is the *first* load, which must be over HTTPS from somewhere: a static host is
the answer. `preview:lan` uses a self-signed certificate, and browsers refuse to register a
service worker on an untrusted one even after the warning is accepted — usable, not installable.

### Browser-specific gotchas already paid for

- **Serve `zeroperl.wasm` at the site root.** In a browser zeroperl fetches
  `./zeroperl.wasm` relative to the *document*, not the module. `vite-plugin-zeroperl.ts`
  does it. Any shell needs the same arrangement.
- **A secure context is required for writes** (`crypto.randomUUID`). `localhost` counts.
- **`readTags` must use `-G`, not `-G0:1`.** The latter emits
  `EXIF:ExifIFD:DateTimeOriginal`, so no date ever resolves — and it hides behind
  `Composite:*`, which keeps working. Pinned by a regression test.
- **The browser cannot preserve file mtime.** Surfaced in the UI as `MTIME_LIMITATION`.

### Do not add drag-and-drop onto the map

It was built and removed. An HTML5 drag over a canvas that MapLibre is already tracking
pointer events on made the interface misbehave, and select-then-click is the better gesture
regardless: it handles one photo and fifty identically, with no second code path.

Note that `draggable={false}` on the thumbnail `<img>` is load-bearing. Browsers make images
draggable by default, so without it a click-and-drag on a thumbnail starts a native image
drag with a ghost image, which reads as a bug.

### Below 900px it is one pane at a time, not a squeezed desktop

The sidebar was `max-width: 42vw` — about 150px on a phone — so the photo list was crushed to
nothing and "select all" was the only workable gesture. Stacking both panes was not enough
either: the map took 40vh, the list got what was left behind a wall of chrome, and the collapsed
sections were drawn *on top of* the list's buttons.

So below 900px there are tabs — Photos and Map — each getting the full height. The map is hidden,
never unmounted, because rebuilding a MapLibre instance would discard the tiles, the viewport and
every marker. Chrome is compressed to match: the header actions become one horizontally scrolling
line rather than three wrapped ones, and the destination bar collapses to a single line.

**The sidebar is an accordion: exactly one section open.** That is a structural fix, not a
preference. Independent collapsibles meant two open sections competing for a height neither could
have — the photo list wants the whole sidebar, and the Camera clock is the tallest thing in it
because of the QR code — and every attempt to divide it fairly failed in a different way:

1. the list squeezed to **eight pixels** while the chrome above it kept its size;
2. sections **painted over one another**, because text whose box is shrunk below its own height
   does not clip;
3. and then a Camera clock scrolling inside **three centimetres**, which is what "the camera clock
   section doesn't work" meant.

With one section open there is nothing to divide. Closed sections are their header; the open one
takes what is left. `.section { flex: none }` and `.section.open { flex: 1; min-height: 0 }` is the
whole layout, and the list can go back to a plain `min-height: 0` because nothing competes with it.

Radio semantics, not toggles: clicking the open section does nothing rather than closing it. All
three shut is a sidebar showing nothing, which is not a state worth reaching by accident.

A closed section still answers the question you would open it to ask — `24 · 2 selected · 1 unsaved`,
`Europe/London, 45s fast` — and its body is **unmounted**, not hidden, so a closed clock is not
redrawing a QR code four times a second.

On mobile all of it is undone — `display: block`, nothing flexing, nothing scrolling separately —
so the whole column scrolls as before.

Verified at 375px, 1280x560 and 1280x720, at root font sizes 16, 20 and 24px, with each of the
three sections open in turn: **exactly one open, zero overlaps, and the photo list still scrolls
inside its own section.**

**Use `findOverlaps()` in `dev-preview.tsx`** for any layout check of this kind. It has been written
from scratch three times and produced phantoms every time: an element scrolled out of a container
still reports its real off-screen rect, and an element inside a *closed* `<details>` reports a rect
although nothing is painted. It clips to every scrolling ancestor and asks `checkVisibility()`
first. Do not write a fourth one.

### Opening photographs costs one ExifTool invocation, not one megabyte

The slowest thing the app does, and the reason the file picker exists at all. Measured on a real
6.9MB A6400 JPEG, **median of nine interleaved runs** (`npm run load-cost --workspace spike`):

| | per photo |
|---|---|
| whole 6.9MB file, two calls | 1884 ms |
| 101KB header stub, two calls — *what shipped* | 1921 ms |
| 101KB header stub, **one call** | **1173 ms** |
| one call, tags only — the floor | 1021 ms |

Two conclusions, and the second is the important one:

- **Merging the tags and thumbnail into one call is 1.64x**, and `readTagsAndThumbnail` does it.
  `-n` and `-b` are independent — one renders numbers, the other base64s binary — so the thumbnail
  rides along for ~150 ms instead of costing a second ~900 ms invocation. Verified against all
  seven fixtures: **14/14 identical**, same tags and byte-identical thumbnails.
- **The bytes are nearly free; the invocation is the cost.** Sixty-eight times the data made *no
  measurable difference*. So `readHead` and the header stub are about disk and memory on a phone,
  not about ExifTool — do not expect them to show up in a timing.

**Batching was the next lever, it is worth 8–14x, and it has shipped.**
`npm run batch-read --workspace spike` drives zeroperl directly and reads N header stubs in one
invocation:

| files in one invocation | total | per photo |
|---|---|---|
| 1 | 354–592 ms | 354–592 ms |
| 5 | 619 ms | 124 ms |
| 10 | 750 ms | 75 ms |
| 28 | 1196 ms | **43 ms** |

Every batch returned **one record per file**, with ExifTool reporting "N image files read". A
200-photo card goes from ~70–120 s to **~9 s**, and roughly six times those figures on a phone.

**Error isolation survives batching**, which was the question that decided whether it was safe at
all. With a corrupt file in the middle of five: five records out, the good four intact, and stderr
naming the culprit — `Error: File format error - /broken.jpg`. The exit code is 1 and
`success` is false, so a batch reader **must not treat a non-zero exit as total failure** — the same
lesson as the existing "the wrapper reports `success: false` for a bare warning". Map results by
`SourceFile`, never by index.

**Measured again in a browser, on the shipped path: 350 ms for 16 files against 4701 ms one at a
time — 13.4x, with identical answers.**

#### The ExifTool script is extracted from the dependency at build time

The thing that stood in the way. `@uswriting/exiftool` takes one file per call, and underneath it
is doing something simple enough to do differently — mount the input, append the path to an
**argument list**, run `/exiftool` — except that `/exiftool` is a 100KB Perl script held as a
template literal assigned to a minified binding, and it is not exported.

`exiftool-script.ts` extracts it and `vite-plugin-exiftool-script.ts` serves it as
`virtual:exiftool-script`. **Derived, never vendored**: a committed copy would freeze at today's
version, so `npm update` would move the wrapper and leave the script behind — reading with one
ExifTool and writing with another, which nothing would report. Same shape as
`vite-plugin-zeroperl.ts`, which already serves the WASM out of the dependency.

- **Every failure is a loud build failure.** No fallback to a stale copy, no silent empty string.
  The extractor asserts the result is ≥60KB, starts with Perl's preamble, and contains
  `Image::ExifTool` — because the failure worth guarding against is not "throws" but "returns
  something plausible and truncated", which would still be tens of kilobytes of real Perl.
- **A virtual module, not an asset at the site root.** A module cannot 404 at the moment a user
  opens photographs, and the service worker already covers hashed chunks — a root-level file would
  have needed its own case, and one nobody would notice was missing until a phone was offline. It
  is reached through a dynamic import, so the Perl lands in its own **101KB chunk (31.7KB gzipped)**
  fetched at the same instant as a WASM binary 240 times larger.
- **Unescape in one left-to-right pass, not a chain of `replaceAll`.** Chained, a literal backslash
  followed by a literal backtick comes out right *by luck* — the `` \` `` pass leaves a `\\` for the
  later pass to eat — and stops working the moment somebody reorders the chain. Perl is backslashes
  all the way down, and a mangled one changes what a regular expression matches while the script
  still runs.

#### The three traps, all measured

- **A non-zero exit is not a total failure.** ExifTool exits 1 when *any* file in the batch failed
  while returning good records for all the others.
- **Match by `SourceFile`, never by index.** A failed file means fewer records than files, so
  position *n* out is not file *n* in — and matching by index there attaches every photograph after
  the failure to the wrong metadata. No symptom at all: a few pictures land somewhere plausible and
  wrong, which reads as the camera clock being off.
- **A record is not a successful read.** Given a file that is not a JPEG, ExifTool emits
  `{"SourceFile": "/1_broken.jpg"}` — a record with *nothing* in it — alongside its stderr error.
  The single-file path never sees this, because the wrapper treats any stderr as a failure and
  throws. Read as success it lists as a photograph that merely has no date, so the user places it by
  hand and the *write* is what fails. `readManyTags` therefore judges on content, not on exit code.

**The fallback is per photograph, not per batch.** One unreadable frame in sixteen is retried alone;
the other fifteen keep their batched result. Retrying the whole batch would throw the win away
exactly when a card has a few bad frames, which is when a card usually has any. A photograph is only
ever marked unreadable after being read on its own — so batching cannot cost a photograph, only time.

**Writing is untouched**, still one file at a time through the wrapper. Saving is a deliberate act
the user is already waiting on, the write path took a great deal of measurement to get right, and
there is nothing to gain by putting it on new machinery.

`spike/src/batch-verify.mjs` is the proof it is safe: it drives the real `readManyTags` and the real
extractor over the seven A6400 fixtures, duplicated and with a corrupt file in the middle so the
output is shorter than the input. **93 checks, 0 failures** — every tag and every thumbnail
byte-identical to the one-at-a-time path, and the corrupt file refused rather than reported empty.

**Beware measuring this badly.** The first attempt ran each variant in its own block and reported a
mean of five, and produced impossibilities — tags-and-thumbnail faster than tags alone, a 101KB
stub slower than the 6.9MB file it came from. Variants must be **interleaved round-robin** and
reported as a **median**, or the numbers are measuring drift. `raceVariants` in the spike does it.

### GPX import is the camera clock's other half

`gpx.ts` parses a track and `applyTrack` in `session.ts` places photographs from it. The correction
chain is the whole point: `instantOf` resolves the camera's naive reading through the session's zone
**and** its measured drift, and only then is the track asked where that instant was. Matching an
uncorrected reading puts every photograph somewhere plausible and wrong — which is why the panel
sits directly below Camera clock and restates what clock it is about to use.

Four things that would each be a silent wrong answer:

- **A `<time>` with no zone is read as UTC.** GPX requires UTC and nearly every logger writes the
  `Z`, but `new Date('2024-07-01T11:00:00')` is *local* time in JavaScript — a whole-hours error
  producing coordinates from the wrong part of the walk, with nothing to suggest anything is amiss.
- **The tolerance is measured against the nearest fix, not the interval around it.** An hour parked
  in a café with the logger running leaves two fixes an hour apart; a photo taken one minute after
  the first is where that fix says, whatever the size of the hole that follows it.
- **Longitude is interpolated the short way round.** Straight arithmetic between +179.9 and −179.9
  sweeps backwards across the planet and lands at longitude 0.
- **Photos that already have a location are left alone by default.** A hand-placed photograph is
  somebody's considered judgement, and a track sweeping it aside is a loss Undo can reverse and
  nobody would notice in time to press it. `replaceExisting` is the opt-in.

The parser is **hand-rolled rather than `DOMParser`**, because `packages/core` has zero platform
dependencies by rule and `DOMParser` does not exist in Node — using it would put the matching logic
beyond the test runner, which is exactly where these errors would hide. Note `indexOfClose`: finding
each point's closing tag by lower-casing the document inside the loop is **quadratic**, and it was
measured — 1053 ms to parse 5,000 points, 42 ms after the fix. Folding once outside the loop is fast
but unsound, because `toLowerCase` can change a string's *length* on some Unicode and shift every
offset.

`applyTrack` is one undo step and reports what it skipped, grouped by reason. "18 of 24" with no
explanation is how a tool that is working correctly loses people's trust.

**Interpolate only when *both* neighbours are within the tolerance.** The tolerance answers "is
there a fix near this photograph", which decides whether to place it; it is the wrong question for
*how*. A photo 60s after a fix whose successor is half an hour away was at that fix — interpolating
slides it a thirtieth of the way into a journey it had not started. Shipped wrong on the first cut
and found when Timeline import arrived, because sparse tracks are made almost entirely of such gaps.

### Google Timeline import, because a logger you must remember to start is off when it matters

`google-timeline.ts` converts an export to the same `GpxTrack`; `track-file.ts` sniffs which format
a picked file is **by its first character**, since a Timeline export has been called `Timeline.json`,
`location-history.json` and `Records.json` depending on the year and the phone. `toGpx` writes the
result back out, so a day survives as something every mapping tool reads.

Timeline is *inferred, not recorded*, and the interface says so per track rather than averaging it
away — a match against a real fix is accurate to metres, one against a visit to a building.

- **Three shapes, all live:** `rawSignals` (genuine fixes, best), `semanticSegments[].timelinePath`
  (thinned, road-snapped), and the old Takeout `locations` with `latitudeE7` integers. The last is
  read **only if the others produced nothing**, or an export holding both doubles every fix.
- **Gathered in quality order, and that is load-bearing.** `trackFromPoints` drops points sharing a
  timestamp, keeping the first, and `Array.sort` is stable — so raw fixes must be pushed before
  visit samples or an inferred point displaces a real one. Observed live: 63 points in, 62 out.
- **A visit is expanded into fixes at a 60s step**, not reduced to two endpoints. It asserts a
  *constant* position across an interval, which a point-fix matcher cannot represent; with only the
  ends, a photo taken mid-visit is refused despite the data being perfectly clear.
- **A journey contributes only its endpoints.** The route between is unrecorded, so a photo taken
  mid-journey is correctly refused rather than dropped on a straight line.
- **Timeline quotes numbers inconsistently** — `"0"` beside `5` in one array. `numberish` handles it
  for offsets; coordinates deliberately stay strict, because a coordinate that is not what it should
  be is a reason to discard the point. Equally, `0, 0` is a real place, so a half-parsed position
  must vanish rather than default.
- **iOS exports are a bare array**, and their path times are *minutes from the segment start*, not
  instants. Read as an instant that is 1970, and a photo matched against 1970 never matches at
  all — a silent nothing rather than a visible error.

The fixtures are written from the documented shapes, **not captured from a real export**, and the
tests say so. Google does not document this format and has changed it twice; the parser reports what
it could not recognise for that reason.

Note `decodeEntities` in `gpx.ts`, found by testing the writer against the reader: a hand-rolled XML
reader decodes nothing for free, so a track named `Dad & I` read back as the literal `&amp;`.
`&amp;` must be decoded **last**, or `&amp;lt;` becomes `<` and the reader invents markup.

### Offline map tiles, through addProtocol rather than the service worker

`offline-tiles.ts`. Ground you have looked at online works with no connection. There is no
"download this area" button, deliberately — it would have to be pressed *before* losing signal,
which is the same "remember to start the logger" problem that made Timeline worth supporting.

- **The style is fetched on the main thread and rewritten**, every remote URL becoming
  `snapmapper-tiles://https://...`, and the object handed to MapLibre. A handler only fires for its
  own scheme, so the document has to name it. Glyphs and sprites are redirected too — a vector map
  with no glyphs renders every road and town **silently unlabelled**, which reads as a styling bug
  rather than a missing download.
- **Recursion and rewriting are separate decisions**, and conflating them is how the first version
  failed: it gated recursion on the URL keys, stopped at `sources` — a container, not a URL — and
  never reached the `tiles` array inside. The result cached the fonts and nothing else while
  looking entirely correct. `sources` is deliberately *not* a URL key, or a source's own
  `attribution` would be rewritten and the OSM credit link broken.
- **Never run a tile template through `new URL().toString()`.** `{` and `}` are in the WHATWG path
  percent-encode set, so `{z}/{x}/{y}.pbf` comes back `%7Bz%7D/...` and every request 404s with
  nothing naming the cause. Absolute URLs are left untouched; relative ones have their braces put
  back after resolution.
- **Cache Storage, in its own cache name**, so clearing map tiles cannot touch the app shell or the
  24MB WASM. Cache-first, because a tile for a fixed z/x/y does not change on any timescale that
  matters and network-first would defeat the point.
- **Stats are summed from the responses, not from `navigator.storage.estimate()`** — that covers
  everything the origin has stored, so a "clear map tiles" button would offer to free ten times
  what it frees.

- **A handler must answer in the shape the request asked for**, and getting this wrong took the
  whole map out. `RequestParameters.type` says what MapLibre will do with the bytes, and its own
  fetch is the specification: `arrayBuffer` **and** `image` both want an ArrayBuffer — it makes its
  own Blob from the image bytes — while `json` wants an **already-parsed object**. The first
  version ignored `type` and always returned bytes. Liberty's vector source is
  `{"type":"vector","url":"…/planet"}`, a TileJSON fetched as `json`, and MapLibre does the
  equivalent of `Object.assign({}, data)` on it: given an ArrayBuffer that yields `{}` — **no
  tiles, no zoom range, and no exception**. Every road, label and building vanished with nothing in
  the console, which is why it reported as "the map no longer works" rather than as an error.
- **A TileJSON's own tile URLs have to be rewritten too.** A source given as a `url` keeps its tile
  templates *inside* that document, not in the style, so returning it untouched routes the metadata
  through the cache and every actual tile around it — caching a few kilobytes of JSON and nothing
  else, while looking entirely correct. `prepareJson` runs the same rewrite over anything fetched
  as `json`, so the style, a TileJSON and a sprite index share one path.

**Verified live**: the real Liberty style and its TileJSON fetched through the handler — the
TileJSON arriving as a parsed object with 16 vector layers, its tiles redirected, braces intact and
its attribution untouched — plus a real 784KB vector tile as an ArrayBuffer.

**Still not verifiable in the harness: that MapLibre actually routes through it.** The Browser pane
does not composite, so the map never finishes loading and never requests a tile — measured again
here, with a real `Map` instance sitting at `isStyleLoaded() === false` and zero requests made. That
gap is exactly how the `json` bug shipped, so **the three shapes are now pinned by tests** that were
confirmed to fail against the old handler.

### Place names, and the one field that is not what it looks like

`place.ts` maps a `Place` to tags; `nominatim.ts` in the UI does the asking. Coordinates make a
photograph mappable; **City and Country make it findable** — the question Lightroom, digiKam and
Immich can all answer and a latitude cannot.

- **`IPTC:Country-PrimaryLocationCode` is a three-octet field — ISO 3166-1 *alpha-3*.** Every
  geocoder returns alpha-2, so `FR` is padded to `FR ` and ExifTool refuses the write outright:
  `String too short (padded)`. Found against a real A6400 file. The code therefore goes to
  **`XMP:CountryCode` only**, which is alpha-2 by its own specification. Converting would mean
  carrying the whole alpha-2→alpha-3 table for one legacy field XMP already covers.
- **Fields the service did not fill are omitted, never blanked.** An empty string is ExifTool's
  *delete* value, so writing all five unconditionally would strip a city somebody set by hand
  because this lookup returned only a country.
- **Grouped by rounded position before anything is sent.** `PLACE_PRECISION` is 4 — about 11 m — so
  a fifty-photo walk round a park is three or four requests. A tenth of a degree would be 11 km and
  would put a photograph in the next town's name. This is what makes the free service usable rather
  than abused.
- **Serialised at one request a second across the whole app**, in a module-level promise chain
  rather than a per-call sleep: two geocodes started from different places would otherwise each
  wait politely and then fire together.
- **A miss is cached too.** Somewhere with no address does not acquire one by being asked again.
- **`places` is a second map on the session, not a field on the edit.** A photo whose coordinates
  are already on disk can be named without its position being touched — folding them together
  would make that impossible to express. `pendingPhotos` counts either, or geocoding a saved photo
  would be work the Save button never offered to write.
- **`verifyWrittenLocation` gained `'unchanged'`.** A geocode-only write must not be verified
  against `null`, which asserts the coordinates are *absent* — it would fail for leaving them
  alone. The structural-warning half still runs, which is the half that catches real damage.

Verified against a real 6.9MB A6400 JPEG: **9/9 tags round-trip**, no warnings, coordinates intact,
and a clear leaves nothing behind.

**It is the only feature that needs the network**, and the panel says so before the button —
including that it sends coordinates and never photographs.

### Raw goes in a sidecar, and the raw file is never opened for writing

`raw.ts` and `xmp-sidecar.ts`. The ARW is never read, copied or written when saving, so it cannot be
corrupted, which is the whole argument: exiv2 wrecks Sony ARW writing GPS, and that is why exiv2 is
banned here.

- **An existing sidecar is updated, never replaced.** For a raw file the `.xmp` is the *only* copy
  of its ratings, keywords and develop settings, and the first version wrote a GPS-only file straight
  over it, on the reasoning that "the file it produces did not exist a moment ago". It often did.
  `updateXmpSidecar` gives ExifTool the existing bytes as input, then reads both documents back and
  refuses if any tag it was not asked to change differs — before anything reaches the disk.
- **"Not there" and "could not read it" are different answers.** `readSidecar` returns `undefined`
  only for `NotFoundError` and throws otherwise. Conflating them would replace a sidecar that was
  merely locked. There is no fallback to creating a new one: a file that cannot be parsed is exactly
  the file not to overwrite.
- **Both names are honoured, only one is created.** `DSC01234.xmp` and darktable's
  `DSC01234.ARW.xmp` are both read, and *every one that exists* is updated, so they cannot be left
  disagreeing. With neither, the Lightroom name is created. The user's decision. Its price: a file
  with only the darktable name stays invisible to Lightroom.
- **A JPEG's sidecar is read, never written**, and only while there is no copy in `geotagged/` —
  otherwise a stale sidecar would raise the same question on every visit. `DSC01234.xmp` is not taken
  for a JPEG when a raw file shares its name.
- **ExifTool rewrites the XML**, so the bytes and layout change although the contents do not, and it
  drops lists that were already empty. `npm run sidecar --workspace spike` proves the contents, end
  to end against native ExifTool — 17 checks. Opening the result in Lightroom or darktable has
  **not** been tested.

- **`DSC01234.ARW` → `DSC01234.xmp`, the extension replaced.** The Adobe convention, which is what
  Lightroom, Bridge, Camera Raw, Capture One and GeoSetter look for. The other live convention
  appends (`DSC01234.ARW.xmp`) and is what darktable, RawTherapee and digiKam default to; they are
  mutually exclusive and the user chose Lightroom. Its price is `sidecarCollision`: a RAW+JPEG pair
  shares one basename and therefore one sidecar, which is what Lightroom expects and still worth
  being able to notice.
- **XMP has no `GPSLatitudeRef`.** The hemisphere is inside the value — `33,52.128S`. Passing the
  EXIF ref tags earns `Sorry, XMP:GPSLatitudeRef doesn't exist or isn't writable`, and `classify`
  treats unrecognised stderr as fatal, so it would fail every sidecar write. Give ExifTool signed
  decimals under `-n` and it writes the letter itself.
- **The wrapper's write path cannot make one.** `writeMetadata` always appends an input file and
  always names its output `<uuid>.tmp` — and the *extension* is what tells ExifTool to produce an
  XMP. So this goes through the batch runner, which names its own output and reads the produced file
  back out of the virtual filesystem. `BatchRunner.run` gained an `outputs` argument for it.
- **Clear the output path before the run, not only after.** ExifTool refuses to overwrite an
  existing `-o` target, so a leftover would fail every later sidecar while the *previous*
  photograph's file sat there looking like a result.
- **Judged on the document, not the exit code.** A tag ExifTool declines still produces a file, and
  a sidecar quietly missing its coordinates is worse than a failed write — it leaves something
  plausible on disk and reports success.
- **The sidecar goes beside the raw file, never into `geotagged/`.** Nothing copies the ARW, so a
  sidecar in the output folder would sit alone where no reader will look. That needs the
  photograph's folder, so **raw can only be saved in folder mode** — `showOpenFilePicker` gives no
  access to a parent, and `writeSidecar` refuses with that explanation rather than writing somewhere
  useless.
- **Verified differently from a JPEG.** `verifyWrittenLocation` reads `Composite:GPSLatitude`, which
  an XMP does not have — the value *is* `XMP:GPSLatitude`, so there is nothing to compose it from
  and the check would fail on a perfectly good sidecar. `verifySidecar` compares the XMP tags. The
  structural-warning half has no counterpart and needs none: nothing was rewritten.

`npm run xmp --workspace spike` proves it against **native ExifTool** — 10 checks, 0 failures — and
the same path was run in a browser: a 902-byte sidecar reading back with the hemisphere intact,
`photoshop:City`, `Iptc4xmpCore:CountryCode` and `exif:GPSLatitude` in their proper namespaces.

**Reading an ARW is settled, against a real 24.9MB ILCE-6400 file** — `npm run arw --workspace
spike`. The worry was that ARW is TIFF rather than JPEG, so `buildHeaderStub` does not apply and
`headerOnly` simply hands over whatever it was given, leaving the 1MB head doing all the work
against a format whose IFDs may point anywhere in the file. It holds comfortably:

| head | date | model | coordinates | thumbnail |
|---|---|---|---|---|
| 256KB | ✓ | ✓ | ✓ | 8KB |
| **1MB — what ships** | ✓ | ✓ | ✓ | **8KB** |
| whole 24.9MB file | ✓ | ✓ | ✓ | 8KB |

All three match native ExifTool over the whole file. The thumbnail is the small 8KB one, not the
432KB `PreviewImage` — which is the right choice anyway, and the same one the JPEG path makes.
**Batching works unchanged**: eight files in one invocation with the ARW among them, 1053 ms, every
record correct.

**The file picker offers JPEG only**, with `excludeAcceptAllOption` so raw cannot be chosen
through the dialog's "All files" entry either. Raw picked there could be placed by hand and only
then refused, which is the wrong moment to find out; `describePicked` still warns at import as a
backstop. **`PHOTO_PATTERN` in `browser-file-store.ts` must include `arw`.** It was `/\.jpe?g$/i`, and that
alone would have shipped the whole feature inert: raw can only be *saved* from a folder, so a folder
listing that hides ARW hides the only route raw has.

### Photographs geotagged last week show as placed, and a disagreement is a question

`prior-location.ts` in core decides, `prior-locations.ts` in the UI reads, `ConflictPrompt.tsx`
asks. A photograph done in an earlier session *is* placed — the coordinates are on disk, just not
in the file being read, because saving writes a copy and leaves the original alone.

- **Two files, two tags, and they are not interchangeable.** A JPEG copy at `geotagged/<name>` is
  read through `Composite:GPSLatitude`; a raw file's sidecar through **`XMP:GPSLatitude`**. An XMP
  has no Composite value — there is nothing to compose it from — so asking the wrong one returns
  nothing and the raw photograph goes on looking unplaced with no error anywhere.
- **`-fast2` does read an XMP, and that was an assumption until it was measured.** `readManyTags`
  passes it, and it is already known to skip maker notes — which is why the verification read is
  forbidden from using it. `npm run prior-verify --workspace spike` puts a real geotagged copy and
  a real sidecar through **one mixed invocation** and checks both against native ExifTool:
  **15 checks, 0 failures.**
- **One directory listing decides what to open.** No file is opened speculatively, so a card of a
  thousand untouched frames costs one enumeration rather than a thousand failed opens. Only the
  copies that exist are read, batched, at ~43 ms each.
- **Adopting stages nothing.** These coordinates are already written, so a photograph shown as
  placed from a copy must not then be counted as unsaved work — that would put a number on the Save
  button for a write that has already happened, clearable only by doing it again.

**The precedence rule is asked, not decided**, because neither source is automatically right: the
camera's own fix can be a cold start, and the earlier placement can be last week's mistake. Only a
genuine disagreement is raised — `SAME_PLACE_METRES` is 1 m, and it is deliberately not zero,
because a coordinate that has been through EXIF's rationals and back is not the decimal that went
in and an exact comparison would question every photograph ever saved.

The two answers are **not symmetrical, because the disk is not**. *Use the copy* sets `existing`
and stages nothing — the file already says so. *Keep the original* stages an edit, so the next save
rewrites the copy; leaving it unstaged would look tidier and be a trap, since the disagreement
would still be on disk and the same question would come back next visit having achieved nothing.

**It is driven by an effect, not by the end of loading, and that is load-bearing.** The output
folder is usually not known when the photographs are: in folder mode the destination is prepared
*after* `loadRefs` returns, and through the file picker it is not chosen until somebody presses a
button in the destination bar. A search run at load time finds nothing in either case and never
runs again — the whole feature inert, with nothing to notice. Shipped that way for an hour.

**The effect is keyed on filenames, never on `session.photos`.** Adopting produces a new array, so
an effect watching the array re-runs, adopts, produces another array, and never settles. A test
pins the invariant that adopting cannot change a name.

Two measured things about the prompt. Its sub-labels run at **full opacity**, unlike every other
`button.stacked .sub`: those are footnotes, these are the coordinates being chosen between —
measured on the painted pixels in the light theme, **4.44:1 at 0.85 and 6.13:1 at 1**. And the
touch target is the **label**, not the tick box: 40px measured, where growing the box to 24px would
have made a large square sit in a line of 13px text.

### Markers are photographs, and they point at their spot

`marker-layout.ts` decides, `PhotoMap.tsx` draws. A coloured dot says *something is here*; the
question a review pass actually asks is *which frame is that*, and only the picture answers it.

**Every marker keeps its picture**, on request and as an experiment. The decluttering rule below
is kept rather than deleted, because whether overlapping photographs read better than a map that
swaps between two kinds of marker as you zoom is a question about a real card on a real phone.
`?markers=declutter` restores it — the same shape as `?tiles=raster`, reachable from a phone where
there is no console and no way to rebuild.

**The leader is why the marker is three elements.** `.pin` is the wrapper MapLibre positions; it
draws nothing and reserves the leader's height as padding. `.pin-body` is the visible box and clips
the image to its rounded corners — which is exactly why the leader cannot live on it, since
`overflow: hidden` would cut a protruding triangle off. So the leader is `.pin::after`, drawn in
that padding.

**Anchored `bottom`, so the wrapper's bottom edge — the leader's tip — is the coordinate.** That is
the point of adding it: a centred marker only says "somewhere around here", and half a tile is a
lot of ground. Because the padding belongs to the wrapper, a marker that changes shape changes
nothing about where it points, and no pixel offset is needed anywhere.

**Within a band, what is lower on the screen draws in front** — `depthRanks`. How every map draws
overlap, and what stops a pile looking shuffled. It matters far more now that overlap is the normal
case. Ties break by name so a repaint cannot reshuffle a pile.

**When decluttering, the rule is pixels rather than a zoom threshold**, which was the suggestion and
is the same idea fitted to the data: a photograph draws as a tile unless another is close enough on
screen to collide with it. A day in one town and a fortnight across Europe need different
thresholds and nobody can pick one for both.

- **Recomputed on `zoomend`, never on move.** The distance between two fixed points in screen
  pixels does not change when you pan. Listening to `move` would make markers flip between a
  picture and a dot mid-drag, for no reason the user could see — which is also why this is pairwise
  rather than a grid of screen cells, where two pins either side of a boundary would swap every few
  pixels of pan.
- **A selected photograph always shows its picture**, crowded or not. That is the feature: pick a
  frame in the list, see which picture it is. Safe because selection also brings it to the front.
- **`zIndex` is explicit.** DOM markers stack by insertion order, so the one just selected is
  usually underneath something. Selected 3, pending 2, saved 1.
- **One element, two shapes.** A marker changes between dot and tile constantly; rebuilding it
  would drop the decoded image *and* the drag MapLibre is tracking on it. The `<img>` stays in the
  DOM with its `src` set and is hidden by CSS on a dot, so zooming out and back does not re-decode
  fifty JPEGs.
- **3:2 with `object-fit: cover`**, like the list — the camera embeds a 3:2 frame letterboxed into
  160x120, so a 4:3 box would draw the black bars.
- **The white border and drop shadow stay on both shapes**, and the state moves to a ring *outside*
  them, because the photograph has taken the fill. `styles.test.ts` pins that, and pins
  `--marker-thumb-w` against `THUMB_WIDTH_PX` — the crowding rule is measured in those pixels, and
  the two drifting apart would permit tiles that now overlap while the rule said they fit.

Measured live across z6-z19: tile 72x57 (48 of picture, 9 of leader), dot 18x25, and the leader's
tip **0 px** from the coordinate for every on-screen marker at every zoom. The only non-zero
readings are markers 2.5 million pixels off-screen, where `getBoundingClientRect` loses float
precision — worth knowing before chasing one. `?markers=declutter` still gives 2 tiles and 10 dots
at low zoom, so the experiment is reversible from the address bar.

#### `.pin` is MapLibre's element, not ours

Two ways of forgetting that have now shipped, both with the same symptom — **the map lying about
where the photographs are** — and both invisible in the code:

- **`className`**, below.
- **`position`**. `.maplibregl-marker` sets `position: absolute`, and that is what takes a marker
  out of the flow. `.pin` has the same specificity — one class — and this stylesheet loads later,
  so a `position` here *wins*. A `position: relative` added to anchor the leader put every marker
  back into normal flow, stacking them one marker-height apart down the page: measured as errors of
  57, 114, 171 ... 627 px, an exact multiple per marker. An absolutely positioned element is already
  a containing block, so the leader never needed it.

Add `transform` to the list, which is dead rather than harmful. Anything that positions, rotates or
replaces classes belongs on `.pin-body` or a pseudo-element. `styles.test.ts` forbids `position` and
`transform` on `.pin`; `marker-layout.test.ts` forbids any `.className =` in `PhotoMap.tsx`.

#### Never assign `className` on a marker element

The worst bug this application has had short of writing a wrong coordinate, and it shipped for one
commit. **The map lied about where the photographs were**: they drew as an evenly spaced horizontal
row across the county, which is unmistakable in a screenshot and impossible to explain away.

MapLibre adds `maplibregl-marker` in the `Marker` constructor, and that class is what carries
`position: absolute`. `paint` assigned `element.className = tile ? 'pin pin-tile' : 'pin'`, which
removed it. The markers dropped into normal document flow, and each one's *correct* inline
`transform` then offset it from wherever it had landed in the flow rather than from the map's
origin. Measured: three markers on identical coordinates with identical transforms, rendering at
x = 585, 705 and 721.

Two things make it worth this much text. The inline transform is still right, so nothing in the
code looks wrong and no error is raised. And the old code was `classList.toggle`, so the regression
was a one-word change while adding a third class. A test greps `PhotoMap.tsx` for any `.className =`
— a poor kind of test in general and the right one here, because what went wrong was a *kind of
assignment* with no consequence until the markers were on a real map.

Fixed and measured across z6–z19, dots and tiles, selected and not: **worst error 0.05 px** between
where MapLibre computed the coordinate and where the element is painted, and the anchor holds while
a selected tile grows from 52px to 62px. Note that measuring this in metres is useless — at z6 one
pixel is 2.4 km, so a pixel-perfect marker reports half a kilometre of "drift". Pixels are the only
honest unit.

Related, and the reason the shape looks as it does: **a `transform` in the stylesheet is dead on a
marker**, because MapLibre's inline one always wins. `.pin` carried `transform: rotate(-45deg)` for
months to turn the teardrop's square corner downwards, and it never applied once — the dot is a
circle with one square corner, which is what has shipped all along. The declaration is gone; the
shape is left alone.

#### Effects that ran before the map existed never ran again

Found by this feature and **not caused by it**. The map is built *asynchronously* — the style is
fetched and rewritten before `new maplibregl.Map` is called — so every effect in `PhotoMap` runs at
least once while `map.current` is still null, takes its early return, and is never scheduled again
unless one of its own dependencies happens to change afterwards.

For the markers that is the difference between a map with pins and a map without. It went unnoticed
because the only photographs with locations used to be ones the user had just placed, and placing
changes `pins` and re-runs the effect by luck. **A folder of already-geotagged photographs arrives
with its pins complete and nothing changing afterwards** — which is exactly what the previous
feature made the common case. `mapReady` is bumped when the instance is created and is a dependency
of every effect that reads it.

### The map's mount is a latch, and it needs a release

Reported as *"click start again and it returns me to a page that is bugged — the text width is too
narrow, like it's formatted for mobile"*, which is a layout complaint about a state bug.

The map is mounted the first time it would be visible and hidden rather than unmounted afterwards,
because rebuilding a MapLibre instance discards the tiles, the viewport and every marker. That was
a one-way latch: `goHome` cleared the session and left it set. The landing screen is only laid out
full width when there is no map beside it, so it came back squeezed into the sidebar's 26rem.
Measured at 1900px: **`.landing-main` 375px wide with a 188px hero column, against 1112px and
611px** once released. It genuinely looks like a mobile layout served to a desktop.

`keepMapMounted` in `map-focus.ts` is the rule, beside `isMapVisible` and for the same reason —
each of its answers has been a bug. Ending the session is the release, and nothing is lost by it:
the viewport and the markers belonged to the session that just ended, and the tiles are in Cache
Storage. **The latch must still hold across a phone's tab switch**, which is what it exists for; a
test walks both journeys.

Note why this could not be caught by looking at the landing screen. It is correct on first load and
only wrong on the way back, so the check has to be the *sequence* — landing, session, home — rather
than the page.

### A deleted output folder is repaired, not reported twelve times

Found in use, immediately: the `geotagged` folder was deleted between sessions and the next save
failed with `NotFoundError` **once per photograph**, with nothing saying what had happened and no
way out of it from inside the app.

**A `FileSystemDirectoryHandle` does not survive its directory being deleted**, and there is no way
back to its parent through the API. So the destination now keeps the folder it was *derived* from,
and `ensureDestination` runs before a save: probe, then remake it in that parent, then in the
photographs' own folder (folder mode — read from moments ago, certainly alive), and only then give
up to `copy-pending`, which is a question the destination bar already knows how to ask. It never
falls back to overwriting the originals; that is the one outcome somebody who asked for copies
would least want.

Three details:

- **Enumerating is the probe.** `getFileHandle(name)` throws `NotFoundError` whether the folder is
  missing *or* merely does not contain that file, so it cannot tell them apart. `entries().next()`
  is lazy, costs nothing on a live folder, and throws on a dead one.
- **`restoreOutputFolder` probes too, and forgets a dead handle.** `prepareOutput` reads the *name*
  off the handle and, for a folder already called `geotagged`, returns without touching the disk —
  so a deleted folder restored as a completely convincing destination on every launch and only
  failed at the moment of saving.
- **`listOutputNames` swallows it.** Load time is the wrong moment to raise this, and it produced
  an alarming red banner about an operation nobody had asked for, over a card just opened. "No
  earlier copies were found" is both true and useful there.

The folder-called-`geotagged` case has no parent to remake it in — that is the one that ends in
being asked, and it is the case that actually occurred.

**Known and accepted: choosing *use the copy* is asked again next session.** The original is never
written, so only changing the copy can erase a disagreement, and that answer deliberately changes
nothing on disk. It is rare in the workflow this is for — an A6400 has no GPS receiver, so its
originals carry none and the common case is the silent one. Remembering answers is the fix if it
ever becomes annoying.

### The same selector declared twice is invisible, and it has bitten twice

Reported as *"the button layout on the homepage on mobile isn't neat any more"*: the three ways in
came out two side by side and one orphan with a gap beside it.

`.landing-actions` was declared **twice** at the top level of `styles.css`. A later rule turned it
from a flex row into a grid without removing the earlier one, so the phone override — written as
`flex-direction: column` against the flex version — went on parsing, went on being applied, and did
nothing whatever on a grid. The phone quietly got the desktop layout.

Nothing about that is visible in either rule. Only the *pair* is wrong, only one of the two is ever
in effect, and reading the one you happen to find tells you the wrong thing. `.banner.line` had
been pasted twice as well, and `.map` once more after that. **`styles.test.ts` now fails on any
selector declared more than once outside a media query** — confirmed to fail against the real
duplicate before being kept.

Two things came out of fixing it:

- **A media-query override must come *after* the rule it overrides.** Media queries add no
  specificity, so source order decides. The phone block sits at line ~1400 and the base rule had to
  move above it; left where it was, `grid-template-columns: 1fr` would have lost to the base rule
  by two hundred lines and the fix would have looked like it did nothing.
- **`repeat(auto-fit, minmax(…))` was the wrong tool for exactly three buttons.** Letting the width
  decide is what produced the report — at a phone's width it resolved to two columns. Measured the
  other way too: at a 902px window it gave *five* tracks for three buttons, huddling them against
  the left of an 846px row. `repeat(3, minmax(0, 1fr))` says what is true, and the phone block says
  `1fr`. Verified at 320, 375, 902, 1000 and 1280: the routes fill their row edge to edge at every
  one, one column below the breakpoint and three above it, with no horizontal scroll.

### Three small things that carry their weight

- **Unplaced.** `unplacedPhotos` and one button. A match that places 38 of 45 leaves seven
  scattered through a list of forty-five, and finding those by eye is the tedious part of an
  otherwise automatic job. Hidden when the count is zero — then it is a button that does nothing,
  and its absence is the good news.
- **The review pass.** `ReviewBar.tsx` steps through *staged* edits only, selecting each so the map
  centres on it, with arrow keys because it is repetitive. The failure mode of a track match is not
  a wild outlier — it is a frame a few hundred metres along the road, which is invisible as a pin
  and obvious beside its own photograph. What is already on disk is excluded, or a pass over this
  afternoon's work becomes a pass over the whole card.
- **Accuracy filtering.** `filterByAccuracy` drops fixes the logger itself doubted. Read from an
  explicit `<accuracy>` in metres where a logger writes one, otherwise from `<hdop>` × 5 — HDOP is
  a unitless dilution factor, *not* metres, and `HDOP_METRES` is a rule of thumb good enough to
  separate "fine" from "no idea". Points stating **no** accuracy are kept: most tracks have none,
  and dropping them would empty the track rather than clean it. `accuracyCoverage` hides the dial
  when the track says nothing, because a control that silently does nothing invites you to believe
  you filtered something.

Note the regex in `accuracyOf`: it is built with `new RegExp` from a **template literal**, so `\w`
and `` must be doubled. Written singly, `` is a backspace character and the pattern quietly
matches almost nothing — it shipped that way for one test run.

### A remembered track folder, searched by date

The workflow this serves: a logger running permanently on a phone, writing one GPX per day into one
folder, forever. The folder never changes, so being asked for it every visit is a question with a
permanent answer — and once it is known, "which file covers these photographs" is a question the
photographs answer themselves.

- **Chosen by the times inside the files, never by the dates in their names.** `20240701.gpx`,
  `2024-07-01_walk.gpx` and `track_1719….gpx` are all real, and a file named for the day it was
  *written* is off by one for anything after midnight. `gpxSpan` reads only `<time>` elements — a
  cheap scan, not a parse — and takes **min and max, not first and last**, because
  `<metadata><time>` is the write time and comes first while being later than everything in the file.
- **Midnight needs no special case, and gets none.** Selection is span overlap, so a shoot
  straddling midnight overlaps both files, takes both, and `mergeTracks` sorts it out by timestamp.
  Verified live against 32 files in OPFS: a 23:50–00:10 shoot chose both days.
- **`SELECTION_PAD_MS` is 12 hours**, slack for the camera clock — the one quantity in the selection
  *known* to be wrong. Being generous is free: an extra file contributes points the matcher then
  refuses on its own tolerance. One file too many is invisible; one too few will not place.
- **Spans are cached in `localStorage`, keyed on name + size + mtime.** Keyed on the name alone, a
  logger appending to today's file all day would be answered with the morning's span all afternoon.
  Measured: 32 files read once, then 0 reads and 13 ms. The cache is pruned to files still present,
  or a day of appends leaves a trail of dead keys against a few-megabyte quota.
- **The auto-search is keyed on `session.photos`, not on the session.** Sessions are immutable, so
  every click makes a new one — keying on that restarted the folder search on every selection.

### One file per month is the harder case, and the one in use

A file per day does not scale over years, so the logger is set to one file per month. Selection
needed **no change at all** — span overlap does not care how long a file is, and the turn of the
month is the midnight case one scale up. Size is what changes, in two places:

- **A large file's span is read from its two ends**, not from all of it. `FULL_SCAN_LIMIT` is 2MB;
  above that, 128KB from each end is scanned separately and `mergeSpans` combines them — separately
  so that a `<time>` severed by the slice cannot be misread. `Blob.slice` is a view, so only those
  bytes leave the disk. **Measured: 15 ms to search 75MB across three monthly files.**
- **This is what saves the *current* month.** The file being appended to changes every few minutes,
  so its cache entry is invalid every single time you look — the span cache alone does nothing for
  it. Measured: 4 ms to re-read it after an append, and the new span is picked up, so a shoot late
  on the 31st still finds it.
- **The chosen files are parsed through a window**, `photos ± 6h`. `parseGpx` takes it directly and
  never allocates the points outside — measured on a 25MB month: **526 ms and 5,041 points, against
  744 ms and 259,200 without.** The parse time is dominated by scanning the text either way; what
  the window really buys is the quarter of a million objects not created, and a map showing the
  day's walk rather than a month of travel scribbled over the whole county.
- **An empty result is only an error when no window was given.** A file chosen on span overlap may
  hold nothing in the load window, which is an ordinary answer for the folder search; `parseGpx`
  would otherwise throw "no track points" at the user for a perfectly good file. `timedAnywhere`
  tracks points found *before* windowing, because "did this file have any trkpt" and "did any
  survive the window" are different questions — the tag-fallthrough depends on the first, or a
  windowed-out monthly file would fall through to reading its route points instead.

If the load ever feels slow on a phone, the next lever is byte-ranging the *load* as well as the
span: the file is chronological, so a binary search over slices would find the window's offsets in
about nine probes. It is not done, because it assumes an ordering nothing enforces and 526 ms is
not yet a problem worth that risk.

### Staged edits survive the tab being killed

`session-backup.ts`. The loss this prevents is silent and specific: **Android discards backgrounded
tabs** whenever it wants the memory, and `beforeunload` does not fire for it — the page is not
unloading, it is being destroyed. So the guard against a stray refresh does nothing for the
likeliest way to lose work on a phone, and forty photographs placed by hand look exactly like forty
that were never touched.

- **Debounced at 800 ms.** Placing fifty photographs is one gesture and fifty state changes.
- **Only what cannot be recovered**: the edits, the clock, the measurement. Not the photographs —
  they are on disk. Not the undo history, which nobody expects to survive a crash.
- **Offered, never restored automatically.** These coordinates end up in files, and quietly staging
  edits somebody did not ask for — possibly against a different folder — is how a tool loses trust.
- **`applicableEdits` reports the shortfall.** A backup is offered against whatever folder is open;
  restoring what matches beats refusing because two are missing, and the count is what lets you
  notice you have opened the wrong folder.
- **The stored shape is checked, not trusted.** A restore is a *write* path, and structured clone
  returns whatever an older version wrote. Anything unrecognised is treated as no backup at all.
- **It never throws.** It runs while somebody is tapping a map; private browsing blocks IndexedDB.

### One module owns the IndexedDB schema

`idb.ts`, and this is not tidiness. Two modules opening the same database name with their own
`VERSION` and their own `onupgradeneeded` **breaks outright**: whoever opens first wins, a later
request for a *lower* version throws `VersionError`, and one asking for the same version but
expecting a store the first did not create fails at transaction time — so the symptom appears
somewhere unrelated to the cause. Both stores are now created together and nothing else calls
`indexedDB.open`.

Verified live on the real upgrade path: a v1 database holding a remembered folder, opened by the new
code, comes out at v2 with **the folder intact and the new store usable**.

### Folders are remembered in IndexedDB, and permission is not

`handle-store.ts`. A `FileSystemDirectoryHandle` survives only through structured clone, which
IndexedDB does and `localStorage` does not — there is no JSON-blob version of this.

**A restored handle is real but not necessarily usable.** Chrome drops the grant when the tab
closes, and `requestPermission` only works inside a user gesture — so `rememberedFolder` reports the
permission state and asking is a separate call the UI makes from a button. Requesting on load
throws; treating "needs asking" as "gone" would make the app forget a folder it has. Installed PWAs
may keep the grant, which is the nicest case: nothing is asked at all.

`rememberFolder` and `forgetFolder` **never throw**. Private browsing blocks IndexedDB, and the
symptom of failure must be being asked again next time — not a broken picker. A test pinned this
after the first version took the whole file store down under `node:test`.

**`showOpenFilePicker` gives no access to a file's parent folder**, by design. So "create
`geotagged` beside the photos without asking" is automatic in *folder* mode and impossible in
file-pick mode; there, the chosen output folder is remembered instead, so it is asked once ever.
`outputFolderWithin` is deliberately **not** remembered — it derives from the folder of photographs
currently open, which is a different folder every shoot.

### Camera-clock sync stores the measurement, not the offset

`clock-sync.ts` holds the camera's reading plus the true instant, and `setTimeZone` re-derives
`offsetSeconds` from it. An offset is only valid for the zone it was derived in, so keeping
just the number would leave every GPS timestamp wrong by the zone gap *and* by a stale offset
the moment somebody corrected the zone. `setOffsetSeconds` drops the measurement on purpose.

The true instant comes from a QR code the app displays and the user photographs. QR because
its error correction means a misread cannot silently yield a plausible wrong time — it either
decodes exactly or not at all.

**The code is on the landing screen, and that is about where the card is.** It has to be
photographed *by the camera*, and at the start of a session the camera is the thing holding the
card — so that is the one moment when photographing it is free. Living only in the sidebar panel
meant it could not be reached until photographs were open, which is to say until the card was out,
and the real workflow became: unmount the card, plug it into the phone, pick some photos so the
panel exists at all, unmount again, put it back in the camera, photograph the screen, mount a third
time. To read a code that never needed the card.

Nothing about the measurement was ever coupled to a session — the code encodes an instant, the
camera records it against its own clock, and the difference is read out of the photograph later.
Only the *drawing* was coupled, and only by where it happened to sit. `QrClock.tsx` is that drawing,
used by both `Landing` and `ClockPanel`. The panel keeps its copy for the case where you forgot, but no longer leads with it: by the time
anybody opens that panel the photograph has almost certainly been taken and the card is in the
reader, so **Read clock from photo** is the primary action, and the code itself sits behind
*Didn't photograph the code?* beside the manual entry.

**Its button is the first of the three on the landing screen**, because that is the order the work
happens in: once you have reached for `Select photos…` the card is out of the camera and the moment
has gone. It took two goes to get there — first a link under the hero, then a button down in the
steps list — and both were reported as not obvious enough for something used every shoot.

**`button.feature`, not a second `primary`.** Two filled accent buttons side by side is no emphasis
at all: the eye gets two equal claims and resolves neither. So the clock takes the accent's outline
and wash while `Select photos…` keeps the fill — still the loudest thing on the row after the
primary, and honest about which is the application's main action. Its border is 2px against the
primary's 1px, and `button.feature.big` subtracts that pixel from the padding so the two keep the
same height; measured at 48px for all three.

Contrast, measured off the rendered buttons: **6.88:1 dark, 6.13:1 light** — clear of AA, though
below the 9:1 the filled accent manages, which is the price of an outline treatment.

**Each button carries its own footnote, and that replaced two paragraphs.**
`Select photos…` says *JPEG only*, `Open a whole folder…` says *JPEG and raw*, and the clock says
*Cameras drift — one photo fixes it*. Underneath there had been one paragraph contrasting the two
ways in and another listing the formats, saying the same thing twice in prose nobody reads while
looking for a button. A format belongs on the control it applies to: answered where the question is
asked, and unable to drift out of step with what the button does. The unnumbered clock step in the
list went with them — a button in the hero *and* an entry in the steps is one mention too many for
something optional, and the two would have had to agree forever.

**A sub-label's opacity is composited, so measure what is painted.** `button.stacked .sub` sits at
0.85 rather than the 0.75 used for quiet text elsewhere: at 0.75 the accent-outline button's
sub-label measured **4.60:1** against a naive reading of 6.88, which is AA for body text by a tenth
at 12px on the loudest control on screen. At 0.85 the worst case is 5.44:1.

**The code must not be nested inside a step's description.** `.landing-steps span` is dimmed to
0.75 so a description sits quieter than its heading, and `opacity` compounds down the tree — a
child cannot undo an ancestor's. Nested there the code rendered at 0.75 against the page, measured,
which is the wrong thing to do to the one element on screen whose job is to be read by a camera.

**`QRCode.toCanvas` writes an inline `width` and `height`, so strip them.** An inline style beats
any stylesheet, so every responsive rule aimed at that canvas silently did nothing — a
`.qr canvas { width: 220px }` in the mobile block asked for 220 and got 260 for as long as it
existed. Invisible until 320px, where `max-width: 100%` (which *does* win, because max-width beats
width) shrank the box while the inline height stayed put and the code came out squashed. The
component removes the attribute after each draw so the stylesheet means what it says; the bitmap's
own resolution comes from the width *attribute* and is untouched. Verified by decoding the rendered
canvas with the real jsQR at 320px and 375px: square, in bounds, and parsing back to an instant a
tenth of a second old.

### Every save is verified by reading the file back

`verify-write.ts` re-reads each written file and checks the coordinates landed *and* that
ExifTool raises no structural warning. The warning half is the load-bearing part: a file whose
maker notes have been wrecked still reports perfect coordinates, so a check that only compared
tag values would pass it. That is exactly how `piexifjs` looked from the outside.

Two details that are easy to undo by accident:

- **The verification read must not pass `-fast2`.** Measured: with it, a corrupted file reports
  no warning at all; without it, `[minor] Possibly incorrect maker notes offsets`. `-fast2`
  stops before parsing maker notes. Pinned by a test.
- **A clear is verified as an absence.** Otherwise a clear that silently did nothing passes.

- **Only a *new* structural warning fails the check.** Some cameras write files that carry one from
  the start. When the read-back shows one, the original's warnings are read and compared; an
  ordinary save never pays for that read, and if the original cannot be read the failure stands.
- **`-G0:4`, not `-G`.** In JSON output ExifTool drops a second tag with the same name and group, so
  `-G -a` reports only the *first* warning, and an old harmless one would hide new damage behind it.
  Measured on 13.42 and 13.50; family 4 leaves the ordinary keys alone.

### A warning is not a failure, and the wrapper cannot tell

`@uswriting/exiftool` throws the output away over *any* stderr, even at exit code 0, so files
ExifTool had merely repaired could not be saved. `runner-backend.ts` writes JPEGs through the batch
runner, which hands back the bytes, the stderr and the exit code together; clean files come out
byte-identical to the wrapper's. `npm run warnings --workspace spike` — 57 checks.

- **Exactly two messages are excused outright**: `Entries in X were out of sequence. Fixed.` and
  `Fixed incorrect URI for xmlns:`. Anything unrecognised is still fatal. Never use `-m` instead:
  it would also silence the maker-note warning.
- **Exit code 0 is required.** A failed write still leaves a 2-byte output file.
- **Writes pass `-a`**, because without it only the first warning is printed and a harmless repair
  hides a maker-note complaint.
- **`[minor] Maker notes could not be parsed` is excused on two conditions, both required**: the
  original already said `[minor] Unrecognized MakerNotes`, and the block is byte-identical after the
  write (`makerNoteBytes` in `maker-note.ts`). Some phones write notes ExifTool cannot read, and
  every coordinate write to them raises this. It is the opposite of the byte-identity rule below on
  purpose: that one is about notes ExifTool *understands* and must adjust. The user's decision, for
  every camera, and its price: if such notes hold offsets from the start of the file, they go stale
  with no warning.
- **Still refused, deliberately:** a truncated `PreviewIFD` and a damaged thumbnail.
- **Accented place names need IPTC declared as UTF-8, and never blindly** (`iptc.ts`). This WASM
  build has no Latin charset table, so an undeclared accented name raises `Missing charset Latin`.
  Declaring UTF-8 makes ExifTool convert the captions already there, and without that table it
  destroys them: `Café crème` became `Caf? cr?me`, exit 0, no warning. So the raw block is read
  first. If it holds undeclared accented text, the name goes to XMP only and its IPTC field is
  cleared, so an old one cannot contradict it. The same applies to names over IPTC's byte limits
  (32, or 64 for a country), which used to refuse the save.

A failure is reported as *written but not verified*, not as a plain failure — the bytes are on
disk, and implying otherwise would be worse than saying nothing.

### Do not use byte-identity as the MakerNotes test

This nearly killed the project. Writing GPS to a file with no existing GPS adds a 12-byte IFD entry to
IFD0, which shifts MakerNotes 12 bytes later. Sony's internal offsets are relative to the start of the
*file*, so a correct writer **must** rewrite them — measured: 41 of 37,664 bytes change, every one a
value incremented by exactly 12. Byte-identity failing is the *expected* result; byte-identity holding
while the block moves would be the corruption. Test decoded tag values, plus whether `PreviewImage`
and `ThumbnailImage` still resolve byte-identically, plus ExifTool's own warnings.

Read **[HANDOFF.md](HANDOFF.md)** first — it has the exact next steps. The approved design is in
**[docs/PLAN.md](docs/PLAN.md)**.

## Prerequisites

Not yet installed on the original machine; install these first:

```bash
winget install OpenJS.NodeJS.LTS
```

```bash
winget install OliverBetz.ExifTool
```

On Linux (the project moved to Linux Mint on 2026-10-18 — see `HANDOVER.md` for the full steps):

```bash
sudo apt install -y libimage-exiftool-perl
```

Node 22.18+ or 24+ (the test scripts rely on built-in TypeScript stripping, no build step).
Native ExifTool is the **independent verifier** for the spike — verifying ExifTool-WASM's output
with a separate native ExifTool is what makes the golden-file check meaningful.

There is no `PhilHarvey.ExifTool` in the winget repository; `OliverBetz.ExifTool` is the packaged
Windows installer of Phil Harvey's ExifTool. It installs per-user to
`%LOCALAPPDATA%\Programs\ExifTool` and only registers PATH in the registry, so an already-open
shell will not find it. The spike reads an `EXIFTOOL` environment variable as an absolute-path
override for exactly that case.

## Decisions already made

- **ExifTool stays as the backend.** It is not Windows-only — it is a Perl library that runs
  natively on Linux/macOS/BSD. GeoSetter is Windows-locked because its GUI is Delphi.
- **ExifTool runs via WebAssembly** ([`@uswriting/exiftool`](https://github.com/6over3/exiftool),
  wrapping ExifTool 13.42 on [zeroperl](https://github.com/6over3/zeroperl)) so the same real
  ExifTool runs on desktop and inside an Android webview. No Perl install, no Termux, no server.
- **Never use exiv2.** It corrupts Sony ARW when writing GPS
  ([KDE #326408](https://bugs.kde.org/show_bug.cgi?id=326408)); digiKam moved to ExifTool over
  exactly this. Relevant to the deferred ARW phase.
- **~~Android needs a native shell.~~ Disproved on a device.** Chrome on Android now has the
  File System Access API: a phone picked five photos off a card, wrote them, and read every one
  back verified. The `crbug 40101963` premise the plan rested on is stale. **No Tauri, no
  Capacitor, no Kotlin plugin** — Phase 2 is mostly gone. The remaining argument for a native
  shell is file modification dates, which no browser can set.
- **Licence: elect the Artistic License** where ExifTool and Perl offer the choice. No copyleft on
  our code, and it avoids the GPL/App Store conflict if iOS is ever added.

### `auto` grid rows stretch; `max-content` rows do not

The grid shipped with overlapping photographs, and the cause is worth knowing because it looks like
a spacing mistake and is not.

`.photo-grid` has `flex: 1`, so its height is **definite**. Its implicit rows were `auto`, and auto
rows in a definite-height grid are stretched to share that height out. Measured with ten photos:
**rows of 25.78px for tiles 107px tall** — so every tile overflowed into the ones below it, and the
amount of overlap changed as sections were opened and closed, because that changed the height
available. That is exactly how it was reported.

`grid-auto-rows: max-content` fixes it: a max-content row does not stretch, and a tile's
`aspect-ratio` does contribute to its max-content height. **`align-content: start` alone does not** —
measured, still 25.78px. Verified afterwards at 375px and 1280px, in both grid sizes, with the clock
section open and closed: **zero overlapping pairs** in all of them, against 48 before.

`styles.test.ts` asserts the declaration is still there.

### A second picker cannot be chained after the first

`showDirectoryPicker` and friends only open while the browser considers a **user gesture** to be in
flight. Picking photos and then immediately asking for the output folder looks reasonable and
cannot work: the gesture was spent on the first dialog, and several seconds of metadata reading go
by before the second is reached. It failed with *"Must be handling a user gesture to show a file
picker"* — on desktop and phone alike.

The destination bar asks instead, and **its button is the gesture**. Do not put the two dialogs back
in a row.

### `100dvh`, not `100vh`

On a phone `100vh` is the viewport with the browser chrome *retracted* — a height the page does not
have until you scroll. The app was therefore laid out taller than the screen, and anything anchored
to its bottom, the Save bar included, sat below the fold. `height: 100vh; height: 100dvh;` gives the
real height with a fallback for anything that does not know `dvh`.

### Chrome earns its height or goes

The destination bar was a heading, a reassurance and a row of two buttons, and beside it sat a
banner repeating the pending count the Save button already carries. Measured: **162px of permanent
chrome at 1280px, replaced by 38px** — a single line with a status dot and one link-styled button,
and the duplicate banner deleted. At 375px it is 68px against 160px.

The unanswered case keeps the full treatment, because a destination that has not been chosen is a
blocker rather than a fact.

Also: `prepareOutput` compares folder names **case-insensitively**. Picking a folder already called
`Geotagged` produced `Geotagged/geotagged` — the app dutifully creating a second copy of a folder
that was already there, one capital letter apart.

### Vector tiles, because a raster tile has a resolution and a phone has three times it

The MVP used raster OSM tiles, reasoning that a vector style needs an API key. Right about the key,
wrong about the phone: a raster tile is a **256px bitmap drawn for a 96dpi monitor**, and a modern
phone reports `devicePixelRatio: 3`. Every label was being upscaled threefold — reported as
"slightly blurry, as though it were called for a different pixel density", which is exactly what it
was. The same arithmetic explains "not many placenames": at 3x you see a third of the area a desktop
shows at that zoom, so a third of the labels.

`tiles.ts` points at **OpenFreeMap's `liberty`** — vector, no key, no registration, no request limit.
Labels become glyphs the GPU renders at the device's real resolution, and the style has 25 symbol
layers where the raster rendering had one flattened image.

Positron came first, on the reasoning that the photographs should be the only colourful thing on
screen. **In use that was the wrong trade**: a grey map is harder to *recognise*, and recognising
where a photograph was taken is the whole task. Liberty separates woodland from farmland from
built-up area and draws points of interest, which is what you navigate by. The pins stay findable
because they do not compete on colour — they are the only things on the map with a white outline
and a drop shadow.

### Label density is turned up, per layer, after the style loads

Liberty's `minzoom` gates are tuned for a desktop viewport. On a phone the same zoom covers a
fraction of the ground, so the names that would orient you are not drawn yet and the map is legible
and anonymous. `labelDensity()` brings them forward: **places by two zoom levels, points of interest
and water by one, roads and country names by none.** Roads are dense by nature; countries are legible
at any zoom that shows one, and moving them forward would draw them over what you are looking at.

It also drops `text-padding` from MapLibre's default of 2 to 1 — the collision margin around each
label — so noticeably more survive placement without any of them touching.

Applied to the loaded style through `setLayerZoomRange` and `setLayoutProperty`, not by fetching and
rewriting the JSON: no extra round trip, no flash, and it re-runs on `style.load` if the style is
ever swapped. The decision is a pure function over the layer list, tested against a fixture of
Liberty's **real** layer ids — a made-up fixture would only test the regexes against themselves.

Checked against the live style: 14 of 111 layers adjusted, every road, shield and country label
untouched. **If it is still too sparse, `DENSITY_SHIFTS` is the dial.**

Three things worth not undoing:

- **The raster style stays as a fallback**, and `isStyleLoadFailure` is deliberately narrow: it
  fires for a failed *style document* and not for a tile, a font or a sprite. Falling back because
  one tile 404'd over the sea would throw away a working vector map. OpenFreeMap is donation-funded
  with no uptime guarantee, and an ugly map beats no map.
- **`?tiles=raster` forces the old source.** A diagnostic reachable from a phone, where there is no
  console: it separates "the tiles are wrong" from "the app is wrong" without a rebuild.
- **`ATTRIBUTION` is passed to the control directly.** The style's own credit arrives with its
  TileJSON, so it is missing while loading and missing entirely if the style fails. OpenStreetMap's
  licence has no loading state.
- **`attributionControl: false` on the map, because MapLibre adds one of its own.** Without it,
  adding ours made *two* credit banners stacked at the bottom of the map, each with its own (i)
  button, saying nearly the same thing twice across two lines of a phone screen. Reported from a
  device; measured at one control and 24px afterwards.
- **`ATTRIBUTION` credits OpenStreetMap and deliberately not OpenFreeMap**, and the raster
  fallback's source shares the identical constant rather than a string that reads the same. Both
  are the same trap: MapLibre merges every attribution it can find and dedupes only *exact*
  matches, so anything said twice in slightly different words is printed twice. Nothing is owed to
  a tile host whose tiles never arrived, whereas the OSM credit has to survive a style that never
  loads — which is the whole reason the constant exists.

`pixelRatio` is capped at 2. Past that the difference is invisible at arm's length while the GPU
fills nine times the pixels of a 1x screen, which costs frames when panning on a mid-range phone.

**This could not be verified in the sandbox, and that is worth knowing.** MapLibre fetches tiles and
glyphs inside a worker created from a `blob:` URL, and the harness browser records none of it — zero
tile requests appear even for the raster map that demonstrably works on a device. Style, sprite and
TileJSON fetches were confirmed, the fallback is unit-tested, and the rest needs a real phone.

### The look is "Quiet", and the palette is contrast-driven

Chosen from three mocked directions. Cool paper, soft rules, 9px corners, generous spacing, and one
muted slate teal — teal rather than blue because the photographs are landscapes full of blues and
greens, and a saturated blue accent competes with them. Dark follows the system: the same geometry
and the same teal family on a **soft slate `#1e2427`**, not black, with separation coming from
`--surface` sitting a shade above `--bg` rather than from heavier rules. That is what keeps a dark
interface from looking drawn on.

**The values are measured, not chosen by eye, and `styles.test.ts` reads them back out of
`styles.css`.** The user reported the Save button as illegible and they were right: white on the
first teal was **4.88:1** — legal for body text, muddy on a button. Worse, white on the *dark*
theme's lifted teal is **2.56:1**, an outright failure. So `--accent-ink` is white in the light
theme and near-black in the dark one, both at 9:1 or better, and a test forbids a literal
`color: #fff` in any rule that also sets `background: var(--accent)` — the exact trap, which had
caught both the Save button and the map's placement pill.

The test parses the stylesheet rather than holding its own copy of the palette. A test with its own
copy passes while the app ships something else.

It also asserts the dark block contains **only token overrides, no component selectors**. That is
the whole reason a palette swap is cheap; a component styled inside the media query is a component
maintained twice.

### The mark is a pin with a photograph in it

`Wordmark.tsx` draws it in strokes for the interface; `scripts/make-icons.mjs` draws the same shapes
filled for the launcher, where a 1.7px stroke would vanish. A hill and a sun inside a pin's head —
the two things the app does, and it echoes the markers on the map.

The first attempt was a rounded rectangle with a point hanging off its base, and read unmistakably
as a **speech bubble**: a rounded box with a tail is a tooltip in every interface anyone has used.
Worth remembering before redrawing it.

The wordmark leans on weight — **Snap** at 700 against *mapper* at 400 — because a second colour
would mean a second accent and the palette allows one. It is hidden on a phone once photos are open;
see below.

### Undo and Redo say what they would undo

`SessionAction` in `session.ts` records *what* each history step was — `{kind:'place',count:5}` and
so on — and the UI phrases it: the button reads **Undo place 5**, with the full sentence and the
keyboard shortcut in the tooltip. Structured in core, worded in `describe-action.ts`, because core
has no business choosing English.

The pairing is the part that would drift silently. A history entry holds a *past* state, but the
name people want is the change that **replaced** it, so the action recorded with a past state is the
one applied to leave it — and undoing must carry that action onto the redo stack unchanged, or Redo
offers the name of a different step. A test walks a three-step history down and back up to pin it.

Labels are one word or a word and a count: measured at 375px, "clock offset" left 15px of slack on
the header row and overflowed a 320px screen outright. A test caps the length for that reason.

**The mark is in the top left at every width, and it is the way home.** It used to be hidden once
photos were open on a phone (`header.working h1 { display: none }`), because the full wordmark plus
the two labelled buttons and *More* needed up to 436px of a 375px screen. Removing the way back was
the wrong answer to that; drawing less of it is the right one. Below the breakpoint `App` renders the
**pin alone** — 31px, against a wordmark several times that — and drops the word. Measured at 320px
and 375px, with and without it: **the header is 56px either way**, every action button in bounds,
no sideways scroll. The mark costs nothing.

Clicking it ends the session and returns to the landing screen, and **it asks first when anything is
staged**. Placements live in memory until Save, so this is one of the few controls that can destroy
work, and it sits exactly where every interface puts a harmless "go home". The view mode, the
remembered track folder and the save destination all survive it — they are settings, not session
state, and being asked for the logger's folder again because you tapped the logo would undo the
point of remembering it.

Note `aria-label` on the button rather than a visually-hidden span beside the wordmark: the wordmark
renders "Snapmapper" as real text, so a hidden label is announced *twice*. A label on the button
replaces the content instead of adding to it, and covers the narrow case where only the pin is drawn
and there is no text at all.

Below 360px Redo drops its label too, and Undo keeps its — Undo is the one reached for after a
mis-tap, which is the whole reason the labels exist.

### One class name, two meanings: the header became the loading overlay

Reported from a phone: *"when I load photos, the undo redo and start again buttons appear over the
top and I can't click anything."* The screenshot showed the whole page greyed out with those three
buttons floating in the middle of the screen.

`App` put `working` on the `<header>` to mean *a session is open*, which is what tightens the row on
a phone. `.working` is **also** the full-screen blocking overlay — `position: fixed; inset: 0;
z-index: 30`, dimmed, centring its children. So once photographs were open the header stopped being
a header: it covered the viewport, dimmed everything under it and swallowed every tap, and its
buttons were centred because that is what the overlay does to its children. Measured at 375px, the
header's own box was **375x812**.

Nothing about either declaration is wrong on its own, which is the whole difficulty — the collision
is only visible if you happen to read both files at once. So the test is structural rather than
about one word: **whatever class the header applies, the stylesheet must not position it fixed.**
Confirmed to fail against the real bug before being kept. The modifier is now `in-session`;
measured afterwards at 375px it is `static`, 375x38 and transparent, indistinguishable from a plain
header, while `.working` is still fixed at 375x812.

### Overflow by scrolling is not overflow

The narrow header was one horizontally scrolling row. The user's verdict: *"you wouldn't know to
scroll it if you hadn't told me."* Exactly right, and the reason is structural — the affordance for
horizontal scrolling is a scrollbar, and phones do not draw one until you are already dragging. Half
the buttons may as well not have existed.

`ActionMenu.tsx` replaces it. **Undo and Redo stay visible at every width**, because a mis-tap on
the map is the likeliest mistake here and should cost one touch to undo, not one to open a menu and
another to find the item. Everything else — the folder name, Re-scan, Add photos, the pickers — is
behind a button labelled *More*.

Do not go back to `overflow-x: auto` on `.actions`. It fits the buttons on one line by putting most
of them off-screen.

### Two views, not a size dial

`view-mode.ts` holds one of three values, remembered in localStorage: `list`, `grid-small`,
`grid-large`. Four thumbnail sizes came first and was granularity nobody wanted — the real question
is whether you are *reading* (filenames, times, coordinates, what is staged) or *looking* (finding
the frames you mean).

- **list** — every detail, thumbnails fixed at **160px**, with no size choice, because there is
  nothing to choose between: the camera's embedded JPEG *is* 160x120, so smaller wastes it and
  larger only upscales. At the desktop sidebar's 25rem that leaves 147px for text — the filename
  fits, and the date and coordinates wrap onto two lines, which is fine.
- **grid-small / grid-large** — pictures and tick boxes, no words at all. Tiles are laid out with
  `repeat(auto-fill, minmax(var(--tile-min), 1fr))`, so a row divides exactly with no dead strip at
  the right edge: 4 and 2 columns at 375px, 7 and 4 at 693px.

One stored value rather than a view plus a size, so a size that applies to a view which does not use
it cannot exist. `loadViewMode` falls back on anything unrecognised — including `largest`, which is
what the previous version wrote and what real browsers are still holding.

**The switcher is three icons, and that is one button per mode.** It was four text buttons —
`List`, `Grid`, then `Small` and `Large` appearing beside them once you were in the grid, because
those two words meant nothing on their own and needed `Grid` next to them to be read at all. That
also made the row change length as you used it. Drawn, the size *is* the label: nine squares against
four needs no caption, so the separate `Grid` button had nothing left to do. `ViewIcons.tsx`, and
each icon is a small diagram of the layout it selects — the rare case where a symbol beats its
own name.

**The tiles are filled, and that is arithmetic rather than taste.** Outlined first, like the
wordmark, and it does not survive the sums: a stroke is centred on its path, so a 1.5 stroke takes
0.75 from each side of a gap, and the fine grid's nine 5-unit cells sit on gaps of exactly 1.5 —
neighbouring strokes *meet*, and the icon renders as one solid mesh. Filled cells give the gap you
drew. The icon is 20px rather than 18 for the same reason at the other end: 1.5 units of a 24
viewBox is 1.13 device pixels at 18px, which blurs on a 1x desktop while being invisible on a 3x
phone.

**The grid keeps one non-photographic mark**, and it is deliberate: a dot when a photo has a
location, amber when that location is staged. Whether a frame is already placed is the single fact a
picture cannot tell you, and the one you are working out while placing things. Everything else went.

Selection is one handler shared by rows and tiles — shift-ranges and ctrl-toggles are the fiddly
part and two copies would drift. Verified in the grid: tapping a tile selects only it, tapping its
tick box adds to the selection, and tapping its corner opens the preview while changing nothing.

**That 160x120 is a 3:2 frame letterboxed into 4:3, with black bars top and bottom** — and the row's
box was 4:3, so the app displayed the bars for months. The box is now `aspect-ratio: 3 / 2` with
`object-fit: cover`, which crops off exactly the padding (160/1.5 = 106.67, the height of the actual
picture). `dev-preview.tsx` generates its samples letterboxed the same way, so the crop is tested
against the real shape rather than a convenient one.

The width comes from a `--thumb-w` custom property set on the list, and tile widths from
`--tile-min`. **A fixed `.thumb` width inside the `max-width: 900px` block silently overrode it** —
the control appeared to work, the highlight moved, and the thumbnails did not budge, on precisely
the device the feature was for. Beware declarations in that media query that also exist outside it.

`dev-preview.tsx` now wires selection to the real session functions instead of stubs. With stubs the
rows and tiles looked right and did nothing, so no *behaviour* could be checked there at all — which
is most of what a grid needs checking for.

### The landing screen is a landing screen, not an empty state

What greeted a stranger was the empty state of a working screen: a paragraph of caveats about
folder sizes, and the **device capability report** — which existed to settle whether Android needed
a native shell, a question that has been answered. `Landing.tsx` replaces it with what the app is,
three steps, and the two ways in. The report still exists where it earns its place: in the
sidebar's "This device" section once photos are open, and on the gate screen for a browser that
cannot do this at all, where it is the explanation rather than clutter.

The header's own pick buttons are hidden until a session exists, because having them in the header
*and* the hero made the first impression a toolbar with no subject.

### An invisible update looks exactly like a failed deploy

The worker still refuses to `skipWaiting()` on install — swapping assets under a running page is
how staged edits that have not reached disk get lost. But saying *nothing* was worse than it
sounds: the user loaded the site, saw the previous version, and reasonably concluded the change had
not shipped. It had; their browser was serving the cached shell, exactly as designed.

So the page is now told. `register-sw.ts` watches for a waiting worker and dispatches
`UPDATE_READY_EVENT`; `App` offers **Reload now**, and warns first if there are unsaved changes,
because reloading discards them and nothing can put them back. The worker takes a `skip-waiting`
message and only then claims the page.

Two details that are easy to get wrong: the reload must be driven by `controllerchange`, not fired
straight after the message — reload too early and the old shell answers, so the update appears not
to have happened. And a flag guards against a second controller change reloading a page nobody
asked to reload.

### The full-size preview shows the original, not the embedded preview

**A claim that used to be in this file was wrong, and it was the plan for this feature:** that the
camera's ~400KB `PreviewImage` was "already in the header bytes and unused". Measured on
`DSC00119.JPG` — it sits at **94% into the file**, after the image data, so the header stub does not
contain it:

| approach | cost | result |
|---|---|---|
| `PreviewImage` from the header stub | 1212 ms | **nothing at all** |
| `PreviewImage` from the whole 6.5MB file | 1328 ms | 384KB, 1616x1080 |
| the browser decoding the original bytes | **586 ms** | full 6000x4000 |
| `createImageBitmap` with `resizeWidth: 1600` | 1244 ms | 1600x1067 |

So `PhotoPreview.tsx` hands the original bytes to the browser: faster, full resolution, and no
ExifTool invocation. Note the last row — **downscaling during decode is slower than decoding**, so
resizing to save memory costs more than it saves.

EXIF orientation needs nothing: CSS `image-orientation` defaults to `from-image`, so a portrait
frame arrives upright.

The blob URL must be revoked when the preview changes, and a read that finishes after the user has
moved on must be discarded — otherwise flicking through fifty photos leaks 300MB, and a slow read
replaces the photo now on screen with the one just left.

## Still open

- **The ~1.5MB JS bundle**, fine on desktop and worth code-splitting for a phone. Now precached by
  the service worker, so it is paid once per version rather than per visit.
- **Offline map tiles.** The app opens offline and photos can be placed by coordinates, but the map
  is blank over ground never loaded online. See the PWA section.
- **A dark map style.** The interface is dark and the map is bright, which jars at night. Liberty
  has no dark variant, so it means recolouring the style after load.

Settled:

- **File modification dates do not matter.** Asked and answered: the user does not care, so the one
  thing a browser cannot do costs nothing. **No native desktop build.**
- **The mobile tabs are right.** Confirmed in use — no draggable split needed.
- ~~**Is the horizontally scrolling header row discoverable?**~~ It was not — *"you wouldn't know to
  scroll it if you hadn't told me"* — and it is gone. See the overflow menu above.
- **The name is Snapmapper**, published at https://tinytom21.github.io/snapmapper/ and deployed by
  `.github/workflows/deploy.yml` on every push to `main`.

- **ExifTool-WASM stays.** Q1 passed on real A6400 files, and Phase 1 works on both platforms.
- **No native shell.** Android's File System Access API works; verified by geotagging real photos on
  a phone. Tauri versus Capacitor is not a live question. The 24.2MB WASM is the cost either way.
- **Copies by default**, into a `geotagged` subfolder, not in-place overwrites.

- **Raw ExifTool arguments do reach the write path** via `{ args: [...] }`, proved by effect. But
  `-P` and `-overwrite_original` correctly fail in the sandbox and must not be passed — there is no
  real filesystem, and restoring mtime is the host's job.
- **`piexifjs` is no longer the assumed escape hatch.** It re-serialises EXIF IFDs, which is the exact
  mechanism that corrupts offset-relative MakerNotes — the same reason exiv2 is banned here. It must
  clear the same byte-level check before being trusted.

## Scope

**v1:** JPEG only. **Saved as copies into a `geotagged` subfolder by default**, with writing in
place available — a change from the original plan, made on the user's request and for three
reasons at once: the originals cannot be damaged by a bug here, ungeotagged photos stay visibly
ungeotagged, and since nothing opens the originals for writing the browser's per-file write
permission prompt disappears entirely. Manual placement on a map. Camera-clock/timezone offset
correction. Map showing photos. Online tiles, designed so offline drops in later. Photos read from
the camera's SD card on Android.

**Deferred:** ARW (offer XMP sidecars first), video, built-in track logging, reverse
geocoding, IPTC editing, offline tiles.

## Conventions

- `packages/core` is platform-agnostic TypeScript with **zero platform dependencies**. All file
  access goes through the `FileStore` interface; nothing else in the app touches files.
- ESM throughout (`"type": "module"`).
- Tests use the built-in `node:test` runner. No test framework dependency.

## Rules that matter

- **Never write directly over an original.** Write a temp file in the same directory, then
  replace. A half-written file on a camera card is the worst failure this app has.
- **Never run spike or test code against the only copy of someone's photos.** Copy fixtures first.
  `spike/fixtures/` is gitignored for this reason.
- **Verify with a second implementation.** Round-tripping ExifTool-WASM output through native
  ExifTool is the check that actually proves correctness — particularly that `Sony:MakerNotes`
  survives byte-identical.
