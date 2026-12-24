/**
 * The camera's private maker-note block, copied out of a JPEG so two versions can be compared.
 *
 * Read-only, for the same reason `embedded-thumbnail.ts` may walk a TIFF by hand: nothing here is
 * ever written back. It exists for the one case where ExifTool says it could not parse the notes it
 * was moving, and the question becomes whether it moved them intact.
 *
 * Anything unexpected gives `undefined`, which the caller must treat as "cannot tell", never as
 * "unchanged".
 */

import { findExifSegment } from './embedded-thumbnail.ts';

const EXIF_IFD = 0x8769;
const MAKER_NOTE = 0x927c;
const BYTE = 1;
const LONG = 4;
const UNDEFINED = 7;

/** The bytes of `ExifIFD:MakerNote`, or `undefined` if there is not exactly one, wholly present. */
export function makerNoteBytes(jpeg: Uint8Array): Uint8Array | undefined {
  try {
    const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
    const tiff = findExifSegment(jpeg, view);
    if (tiff === undefined) return undefined;

    const order = view.getUint16(tiff);
    if (order !== 0x4949 && order !== 0x4d4d) return undefined;
    const little = order === 0x4949;
    if (view.getUint16(tiff + 2, little) !== 42) return undefined;

    // Reads past the end throw, and are caught below.
    const onlyEntry = (ifd: number, wanted: number): number | undefined => {
      const found: number[] = [];
      const count = view.getUint16(ifd, little);
      for (let index = 0; index < count; index += 1) {
        const at = ifd + 2 + index * 12;
        if (view.getUint16(at, little) === wanted) found.push(at);
      }
      return found.length === 1 ? found[0] : undefined;
    };

    const pointer = onlyEntry(tiff + view.getUint32(tiff + 4, little), EXIF_IFD);
    if (pointer === undefined || view.getUint16(pointer + 2, little) !== LONG) return undefined;

    const note = onlyEntry(tiff + view.getUint32(pointer + 8, little), MAKER_NOTE);
    if (note === undefined) return undefined;
    const type = view.getUint16(note + 2, little);
    if (type !== UNDEFINED && type !== BYTE) return undefined;

    const length = view.getUint32(note + 4, little);
    // Four bytes or fewer sit in the entry itself, and are no maker note.
    if (length <= 4) return undefined;
    const start = tiff + view.getUint32(note + 8, little);
    if (start + length > jpeg.byteLength) return undefined;

    return jpeg.subarray(start, start + length);
  } catch {
    return undefined;
  }
}
