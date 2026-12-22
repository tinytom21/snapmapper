/**
 * Writing an XMP sidecar, for raw files that must never be opened for writing.
 *
 * Real ExifTool builds the document, exactly as it does everywhere else here. The temptation is to
 * hand-roll it — XMP is RDF/XML, not the binary IFDs that `piexifjs` mangles, so the usual argument
 * does not obviously apply — and it is still the wrong call. The GPS encoding is the fiddly part:
 * XMP does not store signed decimals, it stores `33,52.128S`, degrees and decimal minutes with the
 * hemisphere as a letter. Getting that subtly wrong produces a document that parses, looks
 * plausible, and puts the photograph in the wrong hemisphere.
 *
 * ## The three things measured before this was written
 *
 * `spike/src/xmp-sidecar.mjs`, verified end to end against native ExifTool 13.59 — 10 checks, 0
 * failures:
 *
 *   1. **ExifTool creates an XMP from no input file at all.** Just `-o out.xmp` and some tags. This
 *      matters because it means a sidecar needs no source, so a 25MB ARW never has to be read,
 *      copied or handed to the WASM at all.
 *   2. **The wrapper's write path cannot do it.** `writeMetadata` always appends the input path and
 *      always names its output `<uuid>.tmp` — and the output *extension* is what tells ExifTool to
 *      produce an XMP. So this goes through the batch runner, which can name its own output and
 *      read a produced file back out of the virtual filesystem.
 *   3. **XMP has no `GPSLatitudeRef`.** Passing the EXIF ref tags earns `Sorry, XMP:GPSLatitudeRef
 *      doesn't exist or isn't writable`, and `classify` treats unrecognised stderr as fatal — so
 *      sending them would fail every sidecar write. `buildSidecarTags` exists partly to make that
 *      unrepresentable.
 *
 * The hemisphere survives regardless: given signed decimals under `-n`, ExifTool writes the letter
 * itself, and reading back yields `Composite:GPSLatitudeRef: S` from a latitude of −33.8688.
 */

import type { BatchRunner } from './exiftool-batch.ts';
import type { TagSet } from './exif-tags.ts';
import { assertValidCoordinates, formatDecimal, type Coordinates } from './gps.ts';
import { MetadataWriteError } from './exiftool.ts';
import type { Place } from './place.ts';

/** Where the sidecar is built inside the virtual filesystem. Never touches a real path. */
const OUTPUT_PATH = '/sidecar.xmp';

/**
 * The tags a sidecar carries.
 *
 * **XMP only, and that is a constraint rather than a simplification.** An `.xmp` file holds an XMP
 * packet and nothing else, so the IPTC IIM tags that `buildPlaceTags` writes into a JPEG have
 * nowhere to go here — offering them would earn the same "isn't writable" error as the ref tags.
 * Nothing is lost: `XMP:CountryCode` is the alpha-2 field anyway, and the IIM one is the
 * three-octet legacy field this project already refuses to write.
 *
 * `city`, `state` and `country` land in Adobe's `photoshop:` namespace and the code in
 * `Iptc4xmpCore:` — verified in the produced document — which is precisely what Lightroom reads.
 */
export function buildSidecarTags(coordinates: Coordinates, place?: Place): TagSet {
  assertValidCoordinates(coordinates);

  const tags: TagSet = {
    // Signed decimals, under `-n`. No ref tags: see the header.
    'XMP:GPSLatitude': formatDecimal(coordinates.latitude),
    'XMP:GPSLongitude': formatDecimal(coordinates.longitude),
    'XMP:GPSMapDatum': 'WGS-84',
  };

  if (coordinates.altitude !== undefined) {
    tags['XMP:GPSAltitude'] = formatDecimal(coordinates.altitude);
  }

  return { ...tags, ...(place ? buildSidecarPlaceTags(place) : {}) };
}

/** The place half on its own, for naming a photograph whose sidecar already has coordinates. */
export function buildSidecarPlaceTags(place: Place): TagSet {
  const tags: TagSet = {};

  /*
   * Only what the geocoder actually returned.
   *
   * An empty string is ExifTool's *delete* value, so writing all four unconditionally would be a
   * request to clear them. In a file created from nothing that is merely pointless; the habit is
   * what matters, because the same tags go into JPEGs where it would strip a city set by hand.
   */
  if (place.city) tags['XMP:City'] = place.city;
  if (place.state) tags['XMP:State'] = place.state;
  if (place.country) tags['XMP:Country'] = place.country;
  if (place.countryCode) tags['XMP:CountryCode'] = place.countryCode;

  return tags;
}

/**
 * Build the sidecar and return its bytes.
 *
 * Nothing is mounted and nothing is read: the document is created from the tags alone, so this
 * costs one ExifTool invocation and no file I/O whatever the size of the raw file it describes.
 */
export async function writeXmpSidecar(
  runner: BatchRunner,
  tags: TagSet,
): Promise<Uint8Array> {
  const args = [
    '-n',
    ...Object.entries(tags).map(([tag, value]) => `-${tag}=${value}`),
    '-o', OUTPUT_PATH,
  ];

  const result = await runner.run([], args, [OUTPUT_PATH]);
  const bytes = result.produced?.get(OUTPUT_PATH);

  if (!bytes || bytes.byteLength === 0) {
    throw new MetadataWriteError(
      'ExifTool produced no XMP sidecar',
      result.stderr.trim() || `exit ${String(result.exitCode)}`,
    );
  }

  /*
   * Judged on the document, not on the exit code.
   *
   * A tag ExifTool cannot write is a warning that still produces a file — a sidecar silently
   * missing its coordinates would be worse than a failed write, because it would look like a
   * success and leave a plausible file on disk.
   */
  const text = new TextDecoder().decode(bytes);
  if (!text.includes('<x:xmpmeta')) {
    throw new MetadataWriteError('what ExifTool produced is not an XMP packet', text.slice(0, 200));
  }
  for (const tag of Object.keys(tags)) {
    const local = tag.slice(tag.indexOf(':') + 1);
    if (!text.includes(`:${local}>`)) {
      throw new MetadataWriteError(
        `the sidecar is missing ${tag}`,
        result.stderr.trim() || text.slice(0, 200),
      );
    }
  }

  return bytes;
}

/** Deletes a location, and nothing else, from a sidecar that may hold a great deal else. */
export function buildClearSidecarLocationTags(): TagSet {
  return Object.fromEntries([
    'XMP:GPSLatitude', 'XMP:GPSLongitude', 'XMP:GPSAltitude', 'XMP:GPSAltitudeRef', 'XMP:GPSMapDatum',
  ].map((name) => [name, '']));
}

export function buildClearSidecarPlaceTags(): TagSet {
  return Object.fromEntries([
    'XMP:Location', 'XMP:City', 'XMP:State', 'XMP:Country', 'XMP:CountryCode',
  ].map((name) => [name, '']));
}

/**
 * The one complaint an update may raise and still be accepted.
 *
 * darktable writes empty lists (`<darktable:masks_history><rdf:Seq/>`) and ExifTool drops them.
 * Nothing was in them. Anchored tightly: anything else on stderr refuses the write.
 */
const EMPTY_LIST = /^Warning: \[minor\] Ignored empty rdf:(Seq|Bag|Alt) list\b/;
const TALLY = /^\d+ (image )?files? (created|updated|unchanged|read)$/i;

/**
 * Change some tags in a sidecar that already exists, keeping everything else in it.
 *
 * An existing `.xmp` is where Lightroom and darktable keep ratings, keywords and *every develop
 * setting* — for a raw file it is the only copy of that work. Building a fresh sidecar over it,
 * which is what this application did at first, destroys all of it without a word.
 *
 * So the existing bytes are ExifTool's input, and the result is then **proved** rather than
 * trusted: both documents are read back and every tag that was not asked to change must still be
 * there with the same value. That costs one more invocation, and it runs before anything reaches
 * the disk. Any doubt throws, and there is deliberately no fallback to creating a new sidecar:
 * a file this cannot parse is exactly the file it must not replace.
 */
export async function updateXmpSidecar(
  runner: BatchRunner,
  existing: Uint8Array,
  tags: TagSet,
): Promise<{ bytes: Uint8Array; warnings: readonly string[] }> {
  const result = await runner.run(
    [{ name: 'existing.xmp', bytes: existing }],
    // `-a`, or only the first warning is printed and a dropped empty list could hide a real one.
    ['-n', '-a', ...Object.entries(tags).map(([tag, value]) => `-${tag}=${value}`), '-o', OUTPUT_PATH],
    [OUTPUT_PATH],
  );

  const warnings: string[] = [];
  const problems: string[] = [];
  for (const line of result.stderr.split(/\r?\n/).map((text) => text.trim())) {
    if (line === '' || TALLY.test(line)) continue;
    (EMPTY_LIST.test(line) ? warnings : problems).push(line);
  }

  const bytes = result.produced?.get(OUTPUT_PATH);
  // A produced file is not proof of success: ExifTool can exit 1 and still leave something behind.
  if (result.exitCode !== 0 || problems.length > 0 || !bytes || bytes.byteLength === 0) {
    throw new MetadataWriteError(
      'the existing sidecar could not be updated safely, so it has been left as it was',
      problems.join('; ') || `exit ${String(result.exitCode)}`,
    );
  }

  await assertOnlyChanged(runner, existing, bytes, tags);
  return { bytes, warnings };
}

/** Groups that describe the file or are derived, rather than being content somebody put there. */
const NOT_CONTENT = /^(SourceFile$|ExifTool:|System:|File:|Composite:|XMP-x:XMPToolkit$)/;

async function assertOnlyChanged(
  runner: BatchRunner,
  before: Uint8Array,
  after: Uint8Array,
  tags: TagSet,
): Promise<void> {
  // `-struct` so nested history and masks are compared whole; `-G1` so two namespaces that share
  // a tag name are not collapsed into one key.
  const read = await runner.run(
    [{ name: 'before.xmp', bytes: before }, { name: 'after.xmp', bytes: after }],
    ['-json', '-n', '-b', '-G1', '-struct'],
  );

  let records: Record<string, unknown>[];
  try {
    records = JSON.parse(read.stdout) as Record<string, unknown>[];
  } catch {
    throw new MetadataWriteError('the updated sidecar could not be checked', read.stderr.trim());
  }

  const was = records.find((record) => record['SourceFile'] === read.paths[0]);
  const now = records.find((record) => record['SourceFile'] === read.paths[1]);
  if (!was || !now) {
    throw new MetadataWriteError('the updated sidecar could not be checked', read.stderr.trim());
  }

  const local = (name: string) => name.slice(name.indexOf(':') + 1);
  const touched = new Set(Object.keys(tags).map(local));

  for (const [key, value] of Object.entries(was)) {
    if (NOT_CONTENT.test(key) || touched.has(local(key))) continue;
    const kept = canonical(value);
    if (kept !== undefined && kept !== canonical(now[key])) {
      throw new MetadataWriteError(
        `updating the sidecar would have changed ${key}, so it has been left as it was`,
      );
    }
  }

  const present = new Set(Object.keys(now).filter((key) => key.startsWith('XMP')).map(local));
  for (const [tag, value] of Object.entries(tags)) {
    if (present.has(local(tag)) !== (value !== '')) {
      throw new MetadataWriteError(
        `the updated sidecar ${value === '' ? 'still has' : 'is missing'} ${tag}`,
      );
    }
  }
}

/** A comparable form, with the empty lists ExifTool legitimately drops treated as absent. */
function canonical(value: unknown): string | undefined {
  const pruned = prune(value);
  return pruned === undefined ? undefined : JSON.stringify(pruned);
}

function prune(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    // Positions matter in a list, so an emptied item is kept as a hole rather than closed up.
    const items = value.map((item) => prune(item) ?? null);
    return items.every((item) => item === null) ? undefined : items;
  }
  if (typeof value === 'object') {
    const fields = Object.entries(value)
      .map(([key, item]) => [key, prune(item)] as const)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return fields.length === 0 ? undefined : fields;
  }
  return value;
}
