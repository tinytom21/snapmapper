import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { writeMetadataSpliced, type MetadataBackend } from '../src/exiftool.ts';
import { makerNoteBytes } from '../src/maker-note.ts';

const NOTES = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
const UNPARSED = 'Warning: [minor] Maker notes could not be parsed';
const UNRECOGNIZED = '[minor] Unrecognized MakerNotes';

/** A JPEG with one maker note, `gap` bytes further in than it need be. */
function jpeg({ notes = NOTES, gap = 0, little = false, copies = 1 } = {}): Uint8Array {
  const exifAt = 26;
  const noteAt = exifAt + 2 + 12 * copies + 4 + gap;
  const tiff = new Uint8Array(noteAt + notes.length);
  const view = new DataView(tiff.buffer);
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    view.setUint16(at, tag, little);
    view.setUint16(at + 2, type, little);
    view.setUint32(at + 4, count, little);
    view.setUint32(at + 8, value, little);
  };
  view.setUint16(0, little ? 0x4949 : 0x4d4d);
  view.setUint16(2, 42, little);
  view.setUint32(4, 8, little);
  view.setUint16(8, 1, little);
  entry(10, 0x8769, 4, 1, exifAt);
  view.setUint16(exifAt, copies, little);
  for (let i = 0; i < copies; i += 1) entry(exifAt + 2 + 12 * i, 0x927c, 7, notes.length, noteAt);
  tiff.set(notes, noteAt);

  const length = tiff.length + 8;
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, length >> 8, length & 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff,
    0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 3, 0xff, 0xd9,
  ]);
}

describe('makerNoteBytes', () => {
  it('finds the block in either byte order, wherever it sits', () => {
    for (const little of [true, false]) {
      assert.deepEqual([...makerNoteBytes(jpeg({ little, gap: 34 })) ?? []], NOTES);
    }
  });

  it('declines rather than guesses', () => {
    assert.equal(makerNoteBytes(new Uint8Array()), undefined);
    assert.equal(makerNoteBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), undefined);
    assert.equal(makerNoteBytes(jpeg({ copies: 2 })), undefined, 'two of them is ambiguous');
    assert.equal(makerNoteBytes(jpeg({ notes: [1, 2, 3] })), undefined);
    const whole = jpeg();
    for (let end = 0; end < whole.length - 20; end += 1) makerNoteBytes(whole.subarray(0, end));
    assert.equal(makerNoteBytes(whole.subarray(0, 60)), undefined, 'cut short');
  });
});

describe('maker notes ExifTool could not parse', () => {
  interface Case {
    original?: Uint8Array;
    written?: Uint8Array;
    before?: readonly string[];
    stderr?: string;
    exitCode?: number;
    unreadable?: boolean;
  }

  async function write(options: Case = {}) {
    let reads = 0;
    const backend: MetadataBackend = {
      write: async () => ({
        ok: true,
        data: options.written ?? jpeg({ gap: 34 }),
        message: options.stderr ?? `${UNPARSED} - /0_made-up.jpg\n`,
        exitCode: options.exitCode ?? 0,
      }),
      read: async () => {
        reads += 1;
        if (options.unreadable) throw new Error('no');
        const tags = Object.fromEntries((options.before ?? [UNRECOGNIZED])
          .map((text, i) => [i === 0 ? 'ExifTool:Warning' : `ExifTool:Copy${i}:Warning`, text]));
        return { ok: true, data: JSON.stringify([tags]), message: undefined };
      },
    };
    const result = await writeMetadataSpliced(backend, options.original ?? jpeg(), 'made-up.jpg', {});
    return { ...result, reads };
  }

  it('allows them when they were never recognised and moved intact, and says so', async () => {
    assert.deepEqual((await write()).warnings, [UNPARSED]);
    assert.deepEqual((await write({ before: ['[minor] Something else', UNRECOGNIZED] })).warnings, [UNPARSED]);
  });

  const refused: Record<string, Case> = {
    'a single changed byte': { written: jpeg({ notes: [...NOTES.slice(0, -1), 99] }) },
    'a shortened block': { written: jpeg({ notes: NOTES.slice(0, -1) }) },
    'a block that vanished': { written: jpeg({ copies: 0 }) },
    'a block that cannot be found to compare': { original: jpeg({ copies: 2 }), written: jpeg({ copies: 2 }) },
    'an original ExifTool had no complaint about': { before: [] },
    'an original with a different maker-note warning': { before: ['[minor] Possibly incorrect maker notes offsets'] },
    'an original that cannot be read': { unreadable: true },
    'a failed exit code': { exitCode: 1 },
    'any other complaint beside it': { stderr: `${UNPARSED} - /x.jpg\nWarning: Truncated PreviewIFD directory. IFD dropped. - /x.jpg` },
    'a message that only resembles it': { stderr: `${UNPARSED}, data lost - /x.jpg` },
  };
  for (const [what, options] of Object.entries(refused)) {
    it(`refuses ${what}`, () => assert.rejects(write(options), { name: 'MetadataWriteError' }));
  }

  it('does not read the original for an ordinary write', async () => {
    assert.equal((await write({ stderr: '' })).reads, 0);
  });
});
