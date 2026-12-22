/**
 * Does saving a raw photograph keep everything already in its sidecar?
 *
 * For a raw file the `.xmp` is the only copy of the ratings, keywords and develop settings, and an
 * early version of this application replaced it with one holding nothing but GPS. So this drives
 * the shipping code from end to end — `saveSession`, the browser store, the batch runner, real
 * ExifTool — against files in a temporary folder, and asks **native ExifTool** what survived.
 *
 *   npm run sidecar --workspace spike
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  assignLocation, clearLocation, createSession, createWasmBackend, entryFromTags, assignPlaces,
} from '@snapmapper/core';

import { extractExifToolScript } from '../../packages/ui/exiftool-script.ts';
import { ZeroperlBatchRunner } from '../../packages/ui/src/batch-runner.ts';
import { createBrowserFileStore } from '../../packages/ui/src/browser-file-store.ts';
import { readPriorLocations } from '../../packages/ui/src/prior-locations.ts';
import { saveSession } from '../../packages/ui/src/save.ts';
import { patchZeroperl } from './patch-zeroperl.mjs';
import { exifToolPath, isMain, note, section } from './support.mjs';

const run = promisify(execFile);
const SYDNEY = { latitude: -33.8688, longitude: 151.2093 };

const packet = (attributes, body) => `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="XMP Core 4.4.0-Exiv2">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
   xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/"
   xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
   xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
   xmlns:darktable="http://darktable.sf.net/" ${attributes}>${body}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

const LIGHTROOM = packet('xmp:Rating="5" xmp:Label="Red" crs:Exposure2012="+0.50" crs:Contrast2012="-12"', `
   <dc:subject><rdf:Bag><rdf:li>holiday</rdf:li><rdf:li>café</rdf:li></rdf:Bag></dc:subject>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Harbour</rdf:li><rdf:li xml:lang="fr">Port</rdf:li></rdf:Alt></dc:title>
   <lr:hierarchicalSubject><rdf:Bag><rdf:li>places|harbour</rdf:li></rdf:Bag></lr:hierarchicalSubject>
   <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>128, 140</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>
   <xmpMM:History><rdf:Seq><rdf:li stEvt:action="saved" stEvt:changed="/metadata"/></rdf:Seq></xmpMM:History>`);

const DARKTABLE = packet(
  'xmp:Rating="3" exif:GPSLatitude="51,30.0N" exif:GPSLongitude="0,7.0W" darktable:xmp_version="5" darktable:history_end="2"', `
   <darktable:masks_history><rdf:Seq/></darktable:masks_history>
   <darktable:history><rdf:Seq>
    <rdf:li darktable:num="0" darktable:operation="exposure" darktable:enabled="1" darktable:params="gz02eJxjYGBg"/>
    <rdf:li darktable:num="1" darktable:operation="filmicrgb" darktable:enabled="1" darktable:params="gz11eJybb"/>
   </rdf:Seq></darktable:history>`);

const GPS_ONLY = packet('exif:GPSLatitude="51,30.0N" exif:GPSLongitude="0,7.0W"', '');

/** Just enough of the File System Access API over a real folder. */
function directoryHandle(root, unreadable = new Set()) {
  return {
    kind: 'directory',
    name: path.basename(root),
    async* entries() {
      for (const name of await readdir(root)) yield [name, { kind: 'file', name }];
    },
    async getFileHandle(name, options = {}) {
      const at = path.join(root, name);
      const exists = (await readdir(root)).includes(name);
      if (!exists && !options.create) throw new DOMException('not found', 'NotFoundError');
      if (!exists) await writeFile(at, '');
      return {
        kind: 'file',
        name,
        async getFile() {
          if (unreadable.has(name)) throw new DOMException('locked', 'NotReadableError');
          return new Blob([await readFile(at)]);
        },
        async createWritable() {
          const parts = [];
          return {
            async write(bytes) { parts.push(Buffer.from(bytes)); },
            async close() { await writeFile(at, Buffer.concat(parts)); },
            async abort() {},
          };
        },
      };
    },
  };
}

export async function verifySidecarUpdate() {
  section('Saving a raw photograph that already has a sidecar');

  await patchZeroperl();
  const zeroperl = await import('@6over3/zeroperl-ts');
  const backend = createWasmBackend(await import('@uswriting/exiftool'));
  const wrapper = await readFile(
    path.join(process.cwd(), '..', 'node_modules', '@uswriting', 'exiftool', 'dist', 'esm', 'index.js'),
    'utf8',
  );
  const runner = new ZeroperlBatchRunner(zeroperl, extractExifToolScript(wrapper));

  let checks = 0;
  let failures = 0;
  const check = (ok, text) => {
    checks += 1;
    if (!ok) failures += 1;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  };

  /** Save one raw photograph in a fresh folder holding `files`, and hand back what is there after. */
  async function scenario(files, stage, unreadable) {
    const root = await mkdtemp(path.join(tmpdir(), 'snapmapper-sidecar-'));
    try {
      for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
      const folder = { id: root, displayName: 'card', directory: directoryHandle(root, unreadable) };
      const ref = { folder, name: 'P1.ARW', sizeBytes: 1, modifiedAtMs: 0, locator: 'P1.ARW' };
      const entry = entryFromTags(ref, { 'EXIF:DateTimeOriginal': '2024:07:01 12:00:00' });
      const store = createBrowserFileStore();
      const session = stage(createSession([entry], { timeZone: 'UTC', offsetSeconds: 0 }));
      const { outcomes } = await saveSession(session, store, backend, undefined, { runner });
      const { priors } = await readPriorLocations([entry], store, backend, runner);

      const after = {};
      const tags = {};
      for (const name of await readdir(root)) {
        after[name] = await readFile(path.join(root, name), 'utf8');
        if (after[name] === files[name]) continue;
        tags[name] = await native(path.join(root, name));
      }
      return { outcome: outcomes[0], after, tags, priors };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async function native(file) {
    const { stdout } = await run(exifToolPath(), ['-json', '-n', '-G1', '-struct', file]);
    return Object.fromEntries(Object.entries(JSON.parse(stdout)[0])
      .filter(([key, value]) => key.startsWith('XMP') && key !== 'XMP-x:XMPToolkit' && value !== ''));
  }

  async function nativeOf(text) {
    const root = await mkdtemp(path.join(tmpdir(), 'snapmapper-sidecar-'));
    try {
      await writeFile(path.join(root, 'a.xmp'), text);
      return await native(path.join(root, 'a.xmp'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const place = (session) => assignLocation(session, ['P1.ARW'], SYDNEY);
  const remove = (session) => clearLocation(place(session), ['P1.ARW']);
  const isGps = (key) => /:GPS/.test(key);
  const kept = (before, now) => Object.entries(before).filter(([key]) => !isGps(key))
    .every(([key, value]) => JSON.stringify(now?.[key]) === JSON.stringify(value));
  const moved = (now) => Math.abs(now?.['XMP-exif:GPSLatitude'] - SYDNEY.latitude) < 1e-6
    && Math.abs(now?.['XMP-exif:GPSLongitude'] - SYDNEY.longitude) < 1e-6;

  const lightroom = await nativeOf(LIGHTROOM);
  const darktable = await nativeOf(DARKTABLE);
  note(`  the samples hold ${Object.keys(lightroom).length} and ${Object.keys(darktable).length} tags`);

  let r = await scenario({ 'P1.ARW': 'raw' }, place);
  check(r.outcome.ok && moved(r.tags['P1.xmp']), 'no sidecar: one is created under the Lightroom name');
  check(r.after['P1.ARW'] === 'raw', 'the raw file is untouched');

  r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': LIGHTROOM }, place);
  check(r.outcome.ok && moved(r.tags['P1.xmp']), `Lightroom sidecar: location added ${r.outcome.message ?? ''}`);
  check(kept(lightroom, r.tags['P1.xmp']), 'every rating, keyword, title and develop setting kept');

  r = await scenario({ 'P1.ARW': 'raw', 'P1.ARW.xmp': DARKTABLE }, place);
  check(r.outcome.ok && moved(r.tags['P1.ARW.xmp']), `darktable sidecar: updated in place ${r.outcome.message ?? ''}`);
  check(kept(darktable, r.tags['P1.ARW.xmp']), 'every edit step kept');
  check(!('P1.xmp' in r.after), 'and no second sidecar appears');
  check(r.priors.length === 1 && Math.abs(r.priors[0].coordinates.latitude - SYDNEY.latitude) < 1e-6,
    'and the next session finds the location there');

  r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': LIGHTROOM, 'P1.ARW.xmp': DARKTABLE }, place);
  check(r.outcome.ok && moved(r.tags['P1.xmp']) && moved(r.tags['P1.ARW.xmp']), 'both present: both agree afterwards');
  check(kept(lightroom, r.tags['P1.xmp']) && kept(darktable, r.tags['P1.ARW.xmp']), 'and both keep their own contents');

  for (const [label, broken] of [['invalid', 'this is not xmp'], ['cut-off', LIGHTROOM.slice(0, 1200)]]) {
    r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': broken, 'P1.ARW.xmp': DARKTABLE }, place);
    check(!r.outcome.ok && r.after['P1.xmp'] === broken && r.after['P1.ARW.xmp'] === DARKTABLE,
      `${label} sidecar: save refused, both files byte-identical`);
  }

  r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': LIGHTROOM }, place, new Set(['P1.xmp']));
  check(!r.outcome.ok && r.after['P1.xmp'] === LIGHTROOM && /could not be read/.test(r.outcome.message),
    'a sidecar that cannot be read is refused and left alone');

  r = await scenario({ 'P1.ARW': 'raw', 'P1.ARW.xmp': DARKTABLE }, remove);
  check(r.outcome.ok && !Object.keys(r.tags['P1.ARW.xmp'] ?? { ':GPS': 1 }).some(isGps),
    `clearing removes the location ${r.outcome.message ?? ''}`);
  check(kept(darktable, r.tags['P1.ARW.xmp']), 'and nothing else');

  r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': GPS_ONLY }, remove);
  check(r.outcome.ok && r.priors.length === 0, `clearing a sidecar holding only a location works ${r.outcome.message ?? ''}`);

  r = await scenario({ 'P1.ARW': 'raw', 'P1.xmp': LIGHTROOM }, (session) => assignPlaces(
    place(session), new Map([['P1.ARW', { city: 'Zürich', country: 'Schweiz', countryCode: 'CH' }]]),
  ));
  check(r.outcome.ok && r.tags['P1.xmp']?.['XMP-photoshop:City'] === 'Zürich' && kept(lightroom, r.tags['P1.xmp']),
    `an accented place name survives ${r.outcome.message ?? ''}`);

  section('Verdict');
  note(`${checks} checks, ${failures} failures.`);
  if (failures > 0) process.exitCode = 1;
}

if (isMain(import.meta.url)) await verifySidecarUpdate();
