/**
 * Fitting place names into IPTC, the old half of a photograph's captions.
 *
 * XMP takes any name. IPTC has two limits, and running into either used to stop the whole save:
 *
 *   - **It does not say what its text is encoded in** unless the file declares UTF-8. ExifTool then
 *     assumes Latin, and this WASM build has no Latin table (`Missing charset Latin`).
 *   - **Its fields are short**, counted in bytes: 32 for a city.
 *
 * Declaring UTF-8 is the fix for the first, but not blindly. ExifTool converts the text already
 * there, and with no Latin table to convert *from* it destroys it. Measured: `Café crème` came back
 * as `Caf? cr?me`, exit code 0 and no warning. So the block is read first, and UTF-8 is declared
 * only when there is nothing in it to damage.
 */

import { decodeBase64, type MetadataBackend } from './exiftool.ts';
import type { TagSet } from './exif-tags.ts';
import { buildHeaderStub, findScanStart } from './jpeg.ts';
import { buildPlaceTags, type Place } from './place.ts';

/** Bytes each field may hold. ExifTool truncates past these, mid-name, with a warning. */
const MAX_BYTES: Readonly<Record<string, number>> = {
  'IPTC:Sub-location': 32,
  'IPTC:City': 32,
  'IPTC:Province-State': 32,
  'IPTC:Country-PrimaryLocationName': 64,
};

/**
 * `buildPlaceTags`, adjusted to what this photograph's IPTC block can take.
 *
 * A name that cannot go into IPTC is written to XMP alone and its IPTC field is **cleared**, not
 * left: an old city there would contradict the new one, and readers disagree about which to
 * believe.
 */
export async function buildJpegPlaceTags(
  backend: MetadataBackend,
  original: Uint8Array,
  name: string,
  place: Place,
): Promise<TagSet> {
  const tags = buildPlaceTags(place);

  for (const [tag, limit] of Object.entries(MAX_BYTES)) {
    const value = tags[tag];
    if (value !== undefined && utf8Length(value) > limit) tags[tag] = '';
  }

  // Plain ASCII means the same in every encoding, so an ordinary name costs no extra read.
  const accented = Object.keys(MAX_BYTES).filter((tag) => !isAscii(tags[tag] ?? ''));
  if (accented.length === 0) return tags;

  if (await canBeUtf8(backend, original, name)) {
    tags['IPTC:CodedCharacterSet'] = 'UTF8';
  } else {
    for (const tag of accented) tags[tag] = '';
  }
  return tags;
}

/** Is every IPTC block in this photograph already UTF-8, or free of anything but ASCII? */
async function canBeUtf8(
  backend: MetadataBackend,
  original: Uint8Array,
  name: string,
): Promise<boolean> {
  try {
    const read = await backend.read({
      bytes: buildHeaderStub(original, findScanStart(original)),
      name,
      // The raw block, because decoded text is exactly what this build gets wrong. `-Warning` is
      // load-bearing: asked for as a tag, warnings go into the JSON. Otherwise they go to stderr
      // and the wrapper throws the answer away, as it does for every A6400 file under `-b`.
      args: ['-json', '-b', '-G4', '-a', '-fast2', '-IPTC', '-Warning'],
    });
    const parsed = JSON.parse(read.data ?? '') as Record<string, unknown>[];
    const [tags] = parsed;
    if (!tags) return false;

    return Object.entries(tags)
      .filter(([key]) => /(^|:)IPTC$/.test(key))
      .every(([, value]) => typeof value === 'string' && value.startsWith('base64:')
        && isUtf8Safe(decodeBase64(value.slice('base64:'.length))));
  } catch {
    // Not knowing is not permission.
    return false;
  }
}

/** Exported for its tests. `false` for anything not understood. */
export function isUtf8Safe(block: Uint8Array): boolean {
  let declared = false;
  let plain = true;

  let at = 0;
  while (at < block.length) {
    // Padding after the last record.
    if (block[at] === 0) {
      if (block.subarray(at).some((byte) => byte !== 0)) return false;
      break;
    }
    if (block[at] !== 0x1c || at + 5 > block.length) return false;

    const record = block[at + 1];
    const dataset = block[at + 2];
    const length = ((block[at + 3] as number) << 8) | (block[at + 4] as number);
    // The top bit marks an extended length, which no caption uses.
    if (length > 0x7fff || at + 5 + length > block.length) return false;

    const value = block.subarray(at + 5, at + 5 + length);
    // 1:90 is CodedCharacterSet, and `ESC % G` is UTF-8.
    if (record === 1 && dataset === 90) {
      declared = value.length === 3 && value[0] === 0x1b && value[1] === 0x25 && value[2] === 0x47;
    } else if (value.some((byte) => byte > 0x7f)) {
      plain = false;
    }
    at += 5 + length;
  }

  return declared || plain;
}

function isAscii(text: string): boolean {
  return [...text].every((character) => (character.codePointAt(0) as number) < 0x80);
}

/** Bytes this text takes in UTF-8. `TextEncoder` is not in this package's types. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0) as number;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}
