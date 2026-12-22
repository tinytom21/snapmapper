import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assignLocation,
  createSession,
  entryFromTags,
  type BatchRunner,
  type FileStore,
  type MetadataBackend,
  type PhotoRef,
} from '@snapmapper/core';

import { saveSession } from '../src/save.ts';

/** How a save treats warnings: ExifTool's on the write, and the photograph's own on the check. */

const HERE = { latitude: 51.4778, longitude: -0.0015 };
const OLD = '[minor] Unrecognized MakerNotes';
const NEW = '[minor] Possibly incorrect maker notes offsets (fix by 12?)';
const REPAIR = 'Warning: [minor] Entries in ExifIFD were out of sequence. Fixed.';

function jpeg(marker: number): Uint8Array {
  const seg = (code: number, payload: number[]) => [0xff, code, 0, payload.length + 2, ...payload];
  return new Uint8Array([
    0xff, 0xd8,
    ...seg(0xe1, [...Array.from('Exif\0\0', (c) => c.charCodeAt(0)), marker]),
    ...seg(0xda, [1, 1, 0, 0, 63, 0]),
    1, 2, 3,
    0xff, 0xd9,
  ]);
}

const ORIGINAL = 1;
const WRITTEN = 2;

interface Options {
  before?: readonly string[];
  after?: readonly string[];
  originalUnreadable?: boolean;
}

async function save(options: Options) {
  const ref: PhotoRef = {
    folder: { id: 'f', displayName: 'f' },
    name: 'made-up.jpg',
    sizeBytes: 100,
    modifiedAtMs: 0,
    locator: 'made-up.jpg',
  };
  const session = assignLocation(
    createSession([entryFromTags(ref, {})], { timeZone: 'Europe/London', offsetSeconds: 0 }), [ref.name], HERE,
  );

  let onDisk = new Uint8Array();
  const store: FileStore = {
    listFolder: async () => [],
    read: async () => jpeg(ORIGINAL),
    async writeAtomic(_, bytes) {
      onDisk = new Uint8Array(bytes);
      return { location: ref.name, replacedOriginal: true, read: async () => onDisk };
    },
  };

  let originalReads = 0;
  const backend: MetadataBackend = {
    write: async () => { throw new Error('the runner should have been used'); },
    async read(input) {
      // The APP1 marker byte says which of the two files this is.
      const isOriginal = input.bytes[12] === ORIGINAL;
      if (isOriginal) originalReads += 1;
      if (isOriginal && options.originalUnreadable) {
        return { ok: false, data: undefined, message: 'Error: could not read' };
      }
      const warnings = (isOriginal ? options.before : options.after) ?? [];
      const tags: Record<string, string | number> = isOriginal ? {} : {
        'Composite:GPSLatitude': HERE.latitude,
        'Composite:GPSLongitude': HERE.longitude,
      };
      warnings.forEach((warning, index) => {
        tags[index === 0 ? 'ExifTool:Warning' : `ExifTool:Copy${index}:Warning`] = warning;
      });
      return { ok: true, data: JSON.stringify([tags]), message: undefined };
    },
  };

  const runner: BatchRunner = {
    async run(_files, _args, outputs) {
      return {
        stdout: '    1 image files created\n',
        stderr: `${REPAIR} - /0_made-up.jpg\n`,
        paths: ['/0_made-up.jpg'],
        exitCode: 0,
        produced: new Map([[outputs?.[0] as string, jpeg(WRITTEN)]]),
      };
    },
  };

  const { outcomes } = await saveSession(session, store, backend, undefined, { runner });
  const [outcome] = outcomes;
  assert.ok(outcome);
  return { outcome, originalReads };
}

describe('saving with warnings', () => {
  it('saves a repaired photograph and reports the repair', async () => {
    const { outcome, originalReads } = await save({});
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.warnings, [REPAIR]);
    assert.equal(originalReads, 0, 'an ordinary save must not read the original back');
  });

  it('passes a structural warning the photograph already had, and lists it', async () => {
    const { outcome, originalReads } = await save({ before: [OLD], after: [OLD] });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.warnings, [REPAIR, OLD]);
    assert.equal(originalReads, 1);
  });

  it('fails a new one hiding behind an old one', async () => {
    const { outcome } = await save({ before: [OLD], after: [OLD, NEW] });
    assert.equal(outcome.writtenButUnverified, true);
    assert.match(outcome.message as string, /incorrect maker notes/);
  });

  it('fails closed when the original cannot be read for comparison', async () => {
    const { outcome } = await save({ after: [OLD], originalUnreadable: true });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.writtenButUnverified, true);
  });
});
