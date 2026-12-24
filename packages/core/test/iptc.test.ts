import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { MetadataBackend } from '../src/exiftool.ts';
import { buildJpegPlaceTags, isUtf8Safe } from '../src/iptc.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 0xff, 0xd9]);
const field = (record: number, dataset: number, value: Iterable<number>) => {
  const bytes = [...value];
  return [0x1c, record, dataset, bytes.length >> 8, bytes.length & 0xff, ...bytes];
};
const UTF8 = field(1, 90, [0x1b, 0x25, 0x47]);
const VERSION = field(2, 0, [0, 4]);
const LATIN = field(2, 120, Buffer.from('Café', 'latin1'));
const ENCODED = field(2, 120, Buffer.from('Café', 'utf8'));

describe('whether an IPTC block can be called UTF-8', () => {
  it('can when it is empty, plain, or already declared', () => {
    assert.equal(isUtf8Safe(new Uint8Array()), true);
    assert.equal(isUtf8Safe(new Uint8Array([...VERSION, ...field(2, 90, Buffer.from('Leeds')), 0, 0])), true);
    assert.equal(isUtf8Safe(new Uint8Array([...UTF8, ...VERSION, ...ENCODED])), true);
  });

  it('cannot when there is accented text in an undeclared or different encoding', () => {
    assert.equal(isUtf8Safe(new Uint8Array([...VERSION, ...LATIN])), false);
    assert.equal(isUtf8Safe(new Uint8Array([...VERSION, ...ENCODED])), false, 'not declared, so not known');
    assert.equal(isUtf8Safe(new Uint8Array([...field(1, 90, [0x1b, 0x2e, 0x41]), ...LATIN])), false);
  });

  it('cannot when the block is not understood', () => {
    assert.equal(isUtf8Safe(new Uint8Array([1, 2, 3])), false);
    assert.equal(isUtf8Safe(new Uint8Array(VERSION.slice(0, -1))), false);
    assert.equal(isUtf8Safe(new Uint8Array([0x1c, 2, 120, 0x80, 4, 0, 0, 0, 1])), false);
    assert.equal(isUtf8Safe(new Uint8Array([...VERSION, 0, 7])), false);
  });
});

describe('place tags for a JPEG', () => {
  function backend(...blocks: number[][]) {
    const calls = { reads: 0 };
    const fake: MetadataBackend = {
      write: async () => { throw new Error('nothing is written here'); },
      read: async ({ args }) => {
        calls.reads += 1;
        // Without this the real wrapper discards the answer over any warning.
        assert.ok(args.includes('-Warning'));
        const tags = Object.fromEntries(blocks.map((block, i) => [
          `${i === 0 ? '' : `Copy${i}`}:IPTC`, `base64:${Buffer.from(block).toString('base64')}`,
        ]));
        return { ok: true, data: JSON.stringify([{ SourceFile: 'x', ':Warning': '[minor] Something', ...tags }]), message: undefined };
      },
    };
    return { fake, calls };
  }
  const build = (fake: MetadataBackend, place: object) => buildJpegPlaceTags(fake, JPEG, 'x.jpg', place);

  it('leaves an ordinary name as it was, with no extra read', async () => {
    const { fake, calls } = backend(LATIN);
    assert.deepEqual(await build(fake, { city: 'Leeds' }), { 'IPTC:City': 'Leeds', 'XMP:City': 'Leeds' });
    assert.equal(calls.reads, 0);
  });

  it('declares UTF-8 when nothing would be damaged', async () => {
    for (const blocks of [[], [VERSION], [[...UTF8, ...ENCODED]]]) {
      assert.deepEqual(await build(backend(...blocks).fake, { city: 'Zürich' }), {
        'IPTC:City': 'Zürich', 'XMP:City': 'Zürich', 'IPTC:CodedCharacterSet': 'UTF8',
      });
    }
  });

  it('keeps an accented name out of IPTC rather than damage a caption there', async () => {
    for (const blocks of [[LATIN], [VERSION, LATIN]]) {
      assert.deepEqual(await build(backend(...blocks).fake, { city: 'Zürich', country: 'Switzerland' }), {
        // Cleared, so that an older city cannot contradict the new one.
        'IPTC:City': '',
        'XMP:City': 'Zürich',
        'IPTC:Country-PrimaryLocationName': 'Switzerland',
        'XMP:Country': 'Switzerland',
      });
    }
  });

  it('does the same when the block cannot be read', async () => {
    const fake: MetadataBackend = {
      write: async () => { throw new Error('no'); },
      read: async () => ({ ok: false, data: undefined, message: 'Error' }),
    };
    assert.equal((await build(fake, { city: 'Zürich' }))['IPTC:City'], '');
  });

  it('leaves a name too long for IPTC to XMP, counting bytes and not letters', async () => {
    const { fake } = backend();
    assert.equal((await build(fake, { city: 'é'.repeat(16) }))['IPTC:City'], 'é'.repeat(16));
    assert.deepEqual(await build(fake, { city: 'é'.repeat(17) }), { 'IPTC:City': '', 'XMP:City': 'é'.repeat(17) });
    assert.equal((await build(fake, { city: 'A'.repeat(33) }))['IPTC:City'], '');
    assert.equal((await build(fake, { country: '東'.repeat(21) }))['IPTC:Country-PrimaryLocationName'], '東'.repeat(21));
    assert.equal((await build(fake, { country: '東'.repeat(22) }))['IPTC:Country-PrimaryLocationName'], '');
  });
});
