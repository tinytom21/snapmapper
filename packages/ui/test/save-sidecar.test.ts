import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assignLocation, clearLocation, createSession, entryFromTags,
  type BatchRunner, type FileStore, type MetadataBackend, type PhotoRef,
} from '@snapmapper/core';

import { createBrowserFileStore, type BrowserFolder } from '../src/browser-file-store.ts';
import { saveSession } from '../src/save.ts';

/**
 * Which sidecar a raw save writes, and above all when it writes none.
 *
 * What ExifTool does to the contents is proved in `spike/src/sidecar-update.mjs`. The fake here
 * models a sidecar as JSON tags so the *routing* can be tested: an early version created a fresh
 * sidecar over whatever was there, and took Lightroom's edits with it.
 */

const HERE = { latitude: 51.5, longitude: -0.1 };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;

const runner: BatchRunner = {
  async run(files, args, outputs) {
    const paths = files.map((file, index) => `/${index}_${file.name}`);
    if (!outputs?.length) {
      const records = files.map((file, index) => ({
        SourceFile: paths[index],
        ...Object.fromEntries(Object.entries(decode(file.bytes)).map(([k, v]) => [`XMP-x:${k}`, v])),
      }));
      return { stdout: JSON.stringify(records), stderr: '', paths, exitCode: 0 };
    }
    const tags = files[0] ? decode(files[0].bytes) : {};
    for (const arg of args.filter((each) => each.startsWith('-XMP:'))) {
      const [name, value] = arg.slice(5).split('=') as [string, string];
      if (value === '') delete tags[name]; else tags[name] = value;
    }
    // A created sidecar is checked for its XML, so it needs some.
    const text = JSON.stringify(files[0]
      ? tags : { ...tags, xml: `<x:xmpmeta ${Object.keys(tags).map((k) => `:${k}>`).join('')}` });
    return {
      stdout: '', stderr: '', paths, exitCode: 0,
      produced: new Map([[outputs[0] as string, new TextEncoder().encode(text)]]),
    };
  },
};

const backend = {
  async read(input: { bytes: Uint8Array }) {
    const tags = Object.fromEntries(Object.entries(decode(input.bytes)).map(([k, v]) => [`XMP:${k}`, v]));
    return { ok: true, data: JSON.stringify([tags]), message: undefined };
  },
} as unknown as MetadataBackend;

async function save(files: Record<string, unknown>, options: { clear?: boolean; locked?: string } = {}) {
  const disk = new Map<string, Uint8Array>(Object.entries(files).map(([name, tags]) => [name, encode(tags)]));
  const before = new Map(disk);
  const store = {
    async readSidecar(_ref: PhotoRef, name: string) {
      if (name === options.locked) throw new Error('the card is locked');
      return disk.get(name);
    },
    async writeSidecar(_ref: PhotoRef, name: string, bytes: Uint8Array) {
      disk.set(name, bytes);
      return { location: name, replacedOriginal: false, read: async () => bytes };
    },
  } as unknown as FileStore;

  const ref: PhotoRef = {
    folder: { id: 'f', displayName: 'card' }, name: 'a.ARW', sizeBytes: 1, modifiedAtMs: 0, locator: 'a',
  };
  let session = assignLocation(
    createSession([entryFromTags(ref, {})], { timeZone: 'UTC', offsetSeconds: 0 }), ['a.ARW'], HERE,
  );
  if (options.clear) session = clearLocation(session, ['a.ARW']);
  const { outcomes } = await saveSession(session, store, backend, undefined, { runner });
  const changed = [...disk].filter(([name, bytes]) => before.get(name) !== bytes).map(([name]) => name);
  return { outcome: outcomes[0]!, disk, changed };
}

describe('saving a raw photograph beside existing sidecars', () => {
  it('creates the Lightroom name only when there is no sidecar at all', async () => {
    const { outcome, changed } = await save({});
    assert.equal(outcome.ok, true, outcome.message ?? '');
    assert.deepEqual(changed, ['a.xmp']);
  });

  it('keeps a rating, keyword and develop setting', async () => {
    const { outcome, disk } = await save({ 'a.xmp': { Rating: 5, Subject: ['holiday'], Exposure2012: '+0.50' } });
    assert.equal(outcome.ok, true, outcome.message ?? '');
    const { GPSLatitude, GPSLongitude, GPSMapDatum, ...rest } = decode(disk.get('a.xmp')!);
    assert.equal(Number(GPSLatitude), HERE.latitude);
    assert.deepEqual(rest, { Rating: 5, Subject: ['holiday'], Exposure2012: '+0.50' });
  });

  it('updates an appended sidecar rather than creating a second file', async () => {
    const { outcome, changed } = await save({ 'a.ARW.xmp': { Rating: 3 } });
    assert.equal(outcome.ok, true, outcome.message ?? '');
    assert.deepEqual(changed, ['a.ARW.xmp']);
  });

  it('updates both when both exist, so they cannot disagree', async () => {
    const { changed } = await save({ 'a.xmp': { Rating: 5 }, 'a.ARW.xmp': { Rating: 3 } });
    assert.deepEqual(changed, ['a.xmp', 'a.ARW.xmp']);
  });

  it('writes nothing when a sidecar exists but cannot be read', async () => {
    const { outcome, changed } = await save({ 'a.ARW.xmp': { Rating: 3 } }, { locked: 'a.xmp' });
    assert.equal(outcome.ok, false);
    assert.match(outcome.message ?? '', /could not be read, so nothing was written/);
    assert.deepEqual(changed, []);
  });

  it('clears the location and nothing else', async () => {
    const { outcome, disk } = await save(
      { 'a.xmp': { Rating: 5, GPSLatitude: '1', GPSLongitude: '2' } }, { clear: true },
    );
    assert.equal(outcome.ok, true, outcome.message ?? '');
    assert.deepEqual(decode(disk.get('a.xmp')!), { Rating: 5 });
  });

  it('has nothing to clear without a sidecar, and says so', async () => {
    const { outcome, changed } = await save({}, { clear: true });
    assert.match(outcome.message ?? '', /no sidecar to remove/);
    assert.deepEqual(changed, []);
  });
});

describe('telling a missing sidecar from an unreadable one', () => {
  const refIn = (error: Error): PhotoRef => ({
    folder: {
      id: 'f', displayName: 'card',
      directory: { async getFileHandle() { throw error; } },
    } as unknown as BrowserFolder,
    name: 'a.ARW', sizeBytes: 1, modifiedAtMs: 0, locator: 'a',
  });

  it('answers undefined only for NotFoundError', async () => {
    const store = createBrowserFileStore();
    assert.equal(await store.readSidecar(refIn(new DOMException('gone', 'NotFoundError')), 'a.xmp'), undefined);
    await assert.rejects(
      () => store.readSidecar(refIn(new DOMException('no', 'NotAllowedError')), 'a.xmp'), /no/,
    );
  });
});
