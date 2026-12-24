/**
 * The save. Reads bytes, writes metadata, replaces the file — one photo at a time.
 *
 * Sequential on purpose. The WASM module keeps one Perl interpreter, so concurrent calls
 * would contend rather than parallelise, and a predictable one-at-a-time progress
 * report is worth more than a speculative speed-up. At ~340 ms per photo on a phone and
 * under 2 s on a desktop, a realistic 10–50 photo session is seconds, not minutes.
 *
 * Every photo gets its own result. Geotagging 50 files and reporting one aggregate
 * "done" is not acceptable when a single file can fail for its own reasons — locked by
 * another program, read-only card, unparseable JPEG.
 */

import {
  VERIFY_ARGS,
  VERIFY_TAGS,
  buildClearLocationTags,
  buildClearPlaceTags,
  buildGeotagTags,
  buildJpegPlaceTags,
  buildClearSidecarLocationTags,
  buildClearSidecarPlaceTags,
  buildSidecarPlaceTags,
  buildSidecarTags,
  appendedSidecarName,
  collectWarnings,
  createRunnerBackend,
  instantOf,
  isRawFile,
  isStructuralWarning,
  pendingPhotos,
  readTags,
  sidecarName,
  updateXmpSidecar,
  verifyWrittenLocation,
  writeMetadataSpliced,
  writeXmpSidecar,
  FileWriteError,
  type BatchRunner,
  type Coordinates,
  type ExpectedLocation,
  type FileStore,
  type MetadataBackend,
  type PhotoEntry,
  type Place,
  type Session,
  type TagSet,
  type WriteVerification,
  type WrittenFile,
} from '@snapmapper/core';

import { headerOnly } from './load-photos.ts';

export interface SaveOutcome {
  readonly name: string;
  readonly ok: boolean;
  readonly message?: string;
  readonly elapsedMs: number;
  /** Warnings ExifTool raised that were judged benign. Worth showing, not alarming. */
  readonly warnings: readonly string[];
  /**
   * Set when the file was written but did not read back as intended.
   *
   * Distinguished from an ordinary failure because the file on disk **has changed**. Saying
   * only "failed" would imply nothing happened, which would be the wrong thing to believe.
   */
  readonly writtenButUnverified?: boolean;
  /** Where the bytes went. Worth showing, since it is not always the original's path. */
  readonly location?: string;
}

export interface SaveOptions {
  /**
   * Read every file back after writing and confirm it says what was intended.
   *
   * On by default. It costs one extra metadata read per photo — a few hundred milliseconds
   * against a write of one to two seconds — and it is the difference between "the write
   * returned successfully" and "the photograph now has the right location in it". For
   * irreplaceable files that is worth paying for every time.
   */
  readonly verify?: boolean;

  /**
   * Needed only to save a **raw** photograph, whose location goes into an XMP sidecar.
   *
   * ExifTool creates a sidecar as a *file*, and the wrapper's write path cannot ask for one: it
   * always names its output `<uuid>.tmp`, and the extension is what decides the format. The batch
   * runner can name its own output and read it back, so that is the route. Absent, raw files fail
   * with a message saying so rather than being silently skipped.
   */
  readonly runner?: BatchRunner | undefined;
}

export interface SaveProgress {
  readonly done: number;
  readonly total: number;
  readonly current: string;
}

/**
 * Write every staged edit.
 *
 * Never throws for a single file's failure: one bad photo must not abandon the other
 * forty-nine, and the caller needs the whole picture to show a result list. Only the
 * names that actually succeeded are returned as saved, so `markSaved` leaves the rest
 * visibly pending.
 */
export async function saveSession(
  session: Session,
  store: FileStore,
  backend: MetadataBackend,
  onProgress?: (progress: SaveProgress) => void,
  options: SaveOptions = {},
): Promise<{ outcomes: SaveOutcome[]; savedNames: string[] }> {
  const verify = options.verify !== false;
  const pending = pendingPhotos(session);
  const outcomes: SaveOutcome[] = [];
  const savedNames: string[] = [];

  for (const [index, entry] of pending.entries()) {
    onProgress?.({ done: index, total: pending.length, current: entry.ref.name });

    const started = performance.now();
    try {
      const { warnings, verification, location } = await writeOne(
        session, entry, store, backend, verify, options.runner,
      );
      const elapsedMs = performance.now() - started;

      if (verification && !verification.ok) {
        // The bytes are on disk. Reporting a bare failure would suggest otherwise, so this
        // says what actually happened, and does not count the photo as saved — leaving it
        // visibly pending rather than silently accepted.
        outcomes.push({
          name: entry.ref.name,
          ok: false,
          writtenButUnverified: true,
          message: 'written, but does not read back as expected: '
            + verification.problems.join('; '),
          elapsedMs,
          warnings: verification.warnings,
          ...(location ? { location } : {}),
        });
        continue;
      }

      outcomes.push({
        name: entry.ref.name,
        ok: true,
        elapsedMs,
        warnings: [...warnings, ...(verification?.warnings ?? [])],
        ...(location ? { location } : {}),
      });
      savedNames.push(entry.ref.name);
    } catch (error) {
      outcomes.push({
        name: entry.ref.name,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        elapsedMs: performance.now() - started,
        warnings: [],
      });
    }
  }

  onProgress?.({ done: pending.length, total: pending.length, current: '' });
  return { outcomes, savedNames };
}

async function writeOne(
  session: Session,
  entry: PhotoEntry,
  store: FileStore,
  backend: MetadataBackend,
  verify: boolean,
  runner: BatchRunner | undefined,
): Promise<{
  warnings: readonly string[];
  verification: WriteVerification | undefined;
  location: string | undefined;
}> {
  const staged = session.edits.get(entry.ref.name);
  const place = session.places.get(entry.ref.name);
  // Either kind of staging is a reason to write. A photo geocoded but not moved has no entry in
  // `edits` at all, and returning here would silently drop the work.
  if (staged === undefined && place === undefined) {
    return { warnings: [], verification: undefined, location: undefined };
  }

  /*
   * A raw file takes an entirely different route, and never gets read or written.
   *
   * The location goes in a sidecar, so the ARW costs no I/O whatever its size. The raw file cannot
   * be damaged this way — but an existing *sidecar* can, and it holds the user's edits. See
   * `writeSidecarFor`.
   */
  if (isRawFile(entry.ref.name)) {
    return writeSidecarFor(session, entry, store, backend, verify, runner, staged, place);
  }

  // One bulk read into bytes. Handing a Blob to the backend is the ~69x mistake.
  const original = await store.read(entry.ref);

  /*
   * Coordinates and place names are independent stagings and are merged into one write.
   *
   * One ExifTool invocation rather than two, which matters for the same reason it matters when
   * reading: the cost is per invocation. It also means a photo cannot end up with its city written
   * and its coordinates not, which is the state that would be hardest to notice and to explain.
   */
  const tags: Record<string, string> = {};

  if (staged !== undefined) {
    Object.assign(tags, staged === null
      ? buildClearLocationTags()
      : buildGeotagTags({
        coordinates: staged,
        // No instant means no GPSDateStamp/GPSTimeStamp, which is correct: a photo with
        // an unreadable date should get coordinates rather than a guessed GPS time.
        ...(instantOf(session, entry) ? { instant: instantOf(session, entry) as Date } : {}),
      }));
  }

  if (place !== undefined) {
    Object.assign(tags, place === null
      ? buildClearPlaceTags()
      : await buildJpegPlaceTags(backend, original, entry.ref.name, place));
  }

  // Through the runner when there is one, because the wrapper discards a good file over any
  // warning at all.
  const writer = runner ? createRunnerBackend(runner, backend) : backend;
  const written = await writeMetadataSpliced(writer, original, entry.ref.name, tags);

  const onDisk = await store.writeAtomic(entry.ref, written.bytes);

  return {
    warnings: written.warnings,
    location: onDisk.location,
    /*
     * Verification is about the coordinates, so a geocode-only write has nothing to compare.
     *
     * That is not a gap: the half of verification that catches real damage is ExifTool's own
     * structural warning on the read-back, and that runs whatever it was asked to check. Passing
     * `null` here would be wrong in a way that matters — `null` asserts the coordinates are
     * *absent*, so a geocode-only write would fail verification for leaving them alone.
     */
    verification: verify
      ? await verifyOne(
        entry, onDisk, backend, staged === undefined ? 'unchanged' : staged, original,
      )
      : undefined,
  };
}

/**
 * Save a raw photograph's location as an XMP sidecar beside it.
 *
 * Deliberately not merged into `writeOne`'s body. Almost nothing is shared: no file is read, no
 * bytes are spliced, the destination is the photograph's own folder rather than the copy folder,
 * the tag set is XMP-only, and the verification asks a different question. Threading all of that
 * through the JPEG path as conditionals would make the one write path that has been carefully
 * measured harder to read, for no gain.
 */
async function writeSidecarFor(
  session: Session,
  entry: PhotoEntry,
  store: FileStore,
  backend: MetadataBackend,
  verify: boolean,
  runner: BatchRunner | undefined,
  staged: Coordinates | null | undefined,
  place: Place | null | undefined,
): Promise<{
  warnings: readonly string[];
  verification: WriteVerification | undefined;
  location: string | undefined;
}> {
  if (!store.writeSidecar || !store.readSidecar) {
    throw new FileWriteError(entry.ref, 'this store cannot write beside a photograph');
  }
  if (!runner) {
    throw new FileWriteError(
      entry.ref,
      'the metadata engine needed for raw sidecars did not load; reload and try again',
    );
  }

  /*
   * Look before writing. A sidecar that is already there belongs to the user and to whichever
   * editor made it, so it is updated, never replaced. If it cannot be read, nothing is written:
   * `readSidecar` throws for that, precisely so it is not mistaken for there being none.
   *
   * Both naming conventions are checked and **every one that exists is updated**. Leaving either
   * behind would put two files beside one photograph saying different things about where it was
   * taken. Only when there is neither is one created, under Lightroom's name.
   */
  const names = [sidecarName(entry.ref.name), appendedSidecarName(entry.ref.name)];
  let found: { name: string; bytes: Uint8Array | undefined }[];
  try {
    found = await Promise.all(names.map(
      async (name) => ({ name, bytes: await store.readSidecar?.(entry.ref, name) }),
    ));
  } catch (error) {
    throw new FileWriteError(
      entry.ref,
      'its existing sidecar could not be read, so nothing was written: '
      + (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }

  const changes: TagSet = {
    ...(staged === null ? buildClearSidecarLocationTags() : {}),
    ...(staged ? buildSidecarTags(staged) : {}),
    // XMP altitude is signed here, so a ref left by another program could flip it on reading.
    ...(staged?.altitude !== undefined ? { 'XMP:GPSAltitudeRef': '' } : {}),
    ...(place === null ? buildClearSidecarPlaceTags() : {}),
    ...(place ? buildSidecarPlaceTags(place) : {}),
  };

  // Everything is prepared before anything is written, so a second sidecar that cannot be updated
  // does not leave the first one changed.
  const ready: { name: string; bytes: Uint8Array }[] = [];
  let expected: ExpectedLocation = staged === undefined ? 'unchanged' : staged;
  const warnings: string[] = [];
  for (const { name, bytes } of found) {
    if (bytes === undefined) continue;
    const updated = await updateXmpSidecar(runner, bytes, changes);
    ready.push({ name, bytes: updated.bytes });
    warnings.push(...updated.warnings);
  }

  if (ready.length === 0) {
    const coordinates = staged ?? entry.existing;
    if (staged === null || !coordinates) {
      throw new FileWriteError(
        entry.ref,
        staged === null
          ? 'it has no sidecar to remove the location from, and the raw file itself is never changed'
          : 'no coordinates to write',
      );
    }
    // A new sidecar always carries coordinates, even when only a place name was staged.
    expected = coordinates;
    ready.push({
      name: names[0] as string,
      bytes: await writeXmpSidecar(runner, buildSidecarTags(coordinates, place ?? undefined)),
    });
  }

  const locations: string[] = [];
  const problems: string[] = [];
  for (const { name, bytes } of ready) {
    const onDisk = await store.writeSidecar(entry.ref, name, bytes);
    locations.push(onDisk.location);
    if (!verify) continue;
    const checked = await verifySidecar(name, onDisk, backend, expected);
    problems.push(...checked.problems.map((problem) => `${name} ${problem}`));
  }

  return {
    warnings,
    location: locations.join(' and '),
    verification: verify ? { ok: problems.length === 0, problems, warnings: [] } : undefined,
  };
}

/**
 * Read the sidecar back off disk and check the coordinates survived.
 *
 * A separate check from `verifyOne`, because the question is different. `verifyWrittenLocation`
 * reads `Composite:GPSLatitude`, which an XMP file does not have — the value *is*
 * `XMP:GPSLatitude`, so there is nothing for ExifTool to compose it from and the comparison would
 * fail on a perfectly good sidecar.
 *
 * The structural-warning half of the usual verification has no counterpart here: that half exists
 * to catch wrecked maker notes, which XMP does not have. Its equivalent for an existing sidecar —
 * that nothing else in it changed — is checked by `updateXmpSidecar` before the write.
 */
async function verifySidecar(
  name: string,
  onDisk: WrittenFile,
  backend: MetadataBackend,
  expected: ExpectedLocation,
): Promise<WriteVerification> {
  const after = await onDisk.read();
  const problems: string[] = [];

  try {
    const tags = await readTags(backend, after, name, [
      'XMP:GPSLatitude', 'XMP:GPSLongitude',
    ]);

    if (expected === 'unchanged') return { ok: true, problems, warnings: [] };
    if (expected === null) {
      if (tags['XMP:GPSLatitude'] !== undefined || tags['XMP:GPSLongitude'] !== undefined) {
        problems.push('still has a location that should have been removed');
      }
      return { ok: problems.length === 0, problems, warnings: [] };
    }

    const latitude = Number(tags['XMP:GPSLatitude']);
    const longitude = Number(tags['XMP:GPSLongitude']);

    // The same tolerance the JPEG path uses: a rounding difference is not a wrong answer.
    if (!closeEnough(latitude, expected.latitude) || !closeEnough(longitude, expected.longitude)) {
      problems.push(
        `reads back as ${latitude}, ${longitude} rather than `
        + `${expected.latitude}, ${expected.longitude}`,
      );
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  return { ok: problems.length === 0, problems, warnings: [] };
}

const VERIFY_TOLERANCE = 1e-6;

function closeEnough(got: number, want: number): boolean {
  return Number.isFinite(got) && Math.abs(got - want) < VERIFY_TOLERANCE;
}

/**
 * Read back what was written and check it says what was intended.
 *
 * Reads through the `WrittenFile` the store handed back, not through `store.read(ref)`. Those
 * are not the same file when copies are being saved, and verifying the *original* while the
 * copy was wrong would be a green tick on the wrong file — the worst kind. The store is the
 * only thing that knows where the bytes went, so it is the only thing that can be asked.
 */
async function verifyOne(
  entry: PhotoEntry,
  onDisk: WrittenFile,
  backend: MetadataBackend,
  expected: ExpectedLocation,
  original: Uint8Array,
): Promise<WriteVerification> {
  const after = await readForVerification(backend, await onDisk.read(), entry.ref.name);
  if ('problem' in after) return { ok: false, problems: [after.problem], warnings: [] };

  const verification = verifyWrittenLocation(after.tags, expected);
  // The original is read only when there is a structural warning to explain, so an ordinary save
  // costs nothing extra.
  if (!verification.warnings.some(isStructuralWarning)) return verification;

  // If it cannot be read there is nothing to excuse the warning with, and the failure stands.
  const before = await readForVerification(backend, original, entry.ref.name)
    .catch(() => undefined);
  if (before === undefined || 'problem' in before) return verification;

  return verifyWrittenLocation(after.tags, expected, collectWarnings(before.tags));
}

async function readForVerification(
  backend: MetadataBackend,
  bytes: Uint8Array,
  name: string,
): Promise<{ tags: Record<string, string | number | undefined> } | { problem: string }> {
  // Only the metadata is needed, so this reads a ~100KB stub rather than pushing the whole
  // photograph back through ExifTool.
  const result = await backend.read({
    bytes: headerOnly(bytes),
    name,
    args: [...VERIFY_ARGS, ...VERIFY_TAGS.map((tag) => '-' + tag)],
  });

  if (!result.data) {
    return { problem: 'could not read the file back: ' + (result.message ?? 'no output') };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.data);
  } catch {
    return { problem: 'the file did not read back as valid metadata' };
  }

  if (!Array.isArray(parsed) || typeof parsed[0] !== 'object' || parsed[0] === null) {
    return { problem: 'no metadata could be read back from the file' };
  }

  return { tags: parsed[0] as Record<string, string | number | undefined> };
}
