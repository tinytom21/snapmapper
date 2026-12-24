/**
 * Do photographs ExifTool warns about now save, and do clean ones come out exactly as before?
 *
 * The wrapper's write path discards its output over any warning, so JPEGs are written through the
 * batch runner instead. This drives the shipping pieces over the real WASM — the runner the app
 * uses, `createRunnerBackend`, `writeMetadataSpliced` and the read-back check — and asks native
 * ExifTool whether the results are right.
 *
 * Fixtures are copied into memory and damaged there. Only temp copies are ever written.
 *
 *   npm run warnings --workspace spike
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { extractExifToolScript } from '../../packages/ui/exiftool-script.ts';
import {
  VERIFY_ARGS,
  VERIFY_TAGS,
  buildClearLocationTags,
  buildGeotagTags,
  buildHeaderStub,
  buildJpegPlaceTags,
  buildPlaceTags,
  collectWarnings,
  createRunnerBackend,
  createWasmBackend,
  findScanStart,
  isStructuralWarning,
  makerNoteBytes,
  verifyWrittenLocation,
  writeMetadataSpliced,
} from '../../packages/core/src/index.ts';

import { patchZeroperl } from './patch-zeroperl.mjs';
import { exifToolPath, listFixtures, listSonyFixtures, note, result, section } from './support.mjs';

const run = promisify(execFile);
const UNPARSED = /Maker notes could not be parsed/;
const WHERE = { latitude: -33.8688, longitude: -70.6693, altitude: 45.7 };
const TAGS = buildGeotagTags({ coordinates: WHERE, instant: new Date('2024-05-17T14:32:08Z') });

await patchZeroperl();

// The app's runner gets its script from a Vite virtual module. Supply the same thing to Node, so
// that what runs here is `batch-runner.ts` itself and not a copy of it.
const require = createRequire(import.meta.url);
const script = extractExifToolScript(await readFile(require.resolve('@uswriting/exiftool')
  .replace(/dist[/\\]cjs[/\\].*$/, 'dist/esm/index.js'), 'utf8'));
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'virtual:exiftool-script'
    ? {
      url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(script)}`)}`,
      shortCircuit: true,
    }
    : next(specifier, context)),
});
const { createBatchRunner } = await import('../../packages/ui/src/batch-runner.ts');

const wrapper = createWasmBackend(await import('@uswriting/exiftool'));
const runner = createRunnerBackend(await createBatchRunner(), wrapper);

const temp = await mkdtemp(path.join(tmpdir(), 'snapmapper-warnings-'));
let failures = 0;
let checks = 0;
function check(pass, text) {
  checks += 1;
  if (!pass) failures += 1;
  result(pass, text);
}

async function native(bytes, args) {
  const file = path.join(temp, 'check.jpg');
  await writeFile(file, bytes);
  const { stdout } = await run(exifToolPath(), [...args, file], {
    encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
const nativeTags = async (bytes) => JSON.parse(
  await native(bytes, ['-json', '-n', '-G0:4', '-a']),
)[0];

async function readBack(bytes) {
  const read = await wrapper.read({
    bytes: buildHeaderStub(bytes, findScanStart(bytes)),
    name: 'x.jpg',
    args: [...VERIFY_ARGS, ...VERIFY_TAGS.map((tag) => `-${tag}`)],
  });
  return JSON.parse(read.data)[0];
}

const scan = (bytes) => Buffer.from(bytes.subarray(findScanStart(bytes)));
const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));
const located = (tags) => Math.abs(tags['Composite:GPSLatitude'] - WHERE.latitude) < 1e-6
  && Math.abs(tags['Composite:GPSLongitude'] - WHERE.longitude) < 1e-6;

/** Just enough TIFF walking to damage a copy in two particular ways. */
function tiffOf(original) {
  const bytes = Buffer.from(original);
  const base = bytes.indexOf('Exif\0\0') + 6;
  const little = bytes.toString('latin1', base, base + 2) === 'II';
  const u16 = (at) => (little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at));
  const u32 = (at) => (little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
  const entries = (ifd) => Array.from({ length: u16(ifd) }, (_, i) => ifd + 2 + 12 * i);
  const ifd0 = base + u32(base + 4);
  const entry = (ifd, tag) => entries(ifd).find((at) => u16(at) === tag);
  const pointer = (ifd, tag) => base + u32(entry(ifd, tag) + 8);
  const exif = pointer(ifd0, 0x8769);
  return { bytes, base, ifd0, exif, entries, entry, u32, makerNote: pointer(exif, 0x927c) };
}

function swapFirstTwo({ bytes, entries }, ifd) {
  const [a, b] = entries(ifd);
  const first = Buffer.from(bytes.subarray(a, a + 12));
  bytes.copy(bytes, a, b, b + 12);
  first.copy(bytes, b);
}

const fixtures = await listSonyFixtures();
if (fixtures.length === 0) {
  note('No fixtures — see spike/fixtures/README.md');
  process.exit(1);
}
const first = new Uint8Array(await readFile(fixtures[0]));

section('(a) Clean files: the same bytes as the wrapper path');
for (const file of fixtures) {
  const original = new Uint8Array(await readFile(file));
  const before = await writeMetadataSpliced(wrapper, original, path.basename(file), TAGS);
  const after = await writeMetadataSpliced(runner, original, path.basename(file), TAGS);
  check(same(before.bytes, after.bytes), `${path.basename(file)}: identical`);
}

section('(b) Entries out of sequence: repaired, saved, nothing lost');
{
  const tiff = tiffOf(first);
  swapFirstTwo(tiff, tiff.ifd0);
  swapFirstTwo(tiff, tiff.exif);
  const damaged = new Uint8Array(tiff.bytes);

  const refused = await writeMetadataSpliced(wrapper, damaged, 'x.jpg', TAGS)
    .then(() => false, () => true);
  check(refused, 'the wrapper path refuses it, which is the fault being fixed');

  const written = await writeMetadataSpliced(runner, damaged, 'x.jpg', TAGS);
  // Two, not one: without `-a` only the first would have been printed.
  check(written.warnings.length === 2, `reported: ${written.warnings.join(' | ')}`);
  check(same(scan(written.bytes), scan(damaged)), 'scan data identical');

  const [was, now] = [await nativeTags(damaged), await nativeTags(written.bytes)];
  // Offsets move when IFD0 grows, and these two are about the file rather than the photograph.
  const ignore = /^(File|System|ExifTool):|Offset$|Start$|^SourceFile$|XMPToolkit|CurrentIPTCDigest/;
  const changed = Object.keys(was)
    .filter((key) => !ignore.test(key) && !/GPS/.test(key) && String(was[key]) !== String(now[key]));
  check(changed.length === 0, `tags retained (${Object.keys(was).length} compared) ${changed.join(', ')}`);
  for (const tag of ['ThumbnailImage', 'PreviewImage']) {
    check(same(await native(damaged, ['-b', `-${tag}`]), await native(written.bytes, ['-b', `-${tag}`])),
      `${tag} byte-identical`);
  }
  check(located(now), 'native ExifTool reads the new location');
  check(verifyWrittenLocation(await readBack(written.bytes), WHERE).ok, 'the save check passes');
}

section('(c) A maker-note warning the file already had');
{
  // An unknown camera whose maker notes are not a directory ExifTool can find.
  const tiff = tiffOf(first);
  const make = tiff.base + tiff.u32(tiff.entry(tiff.ifd0, 0x010f) + 8);
  tiff.bytes.write('ZZZZ', make, 'latin1');
  const length = tiff.u32(tiff.entry(tiff.exif, 0x927c) + 4);
  for (let i = 0; i < length; i += 1) tiff.bytes[tiff.makerNote + i] = [0xff, 0xfe, 0x01, 0x80][i % 4];
  const damaged = new Uint8Array(tiff.bytes);

  const original = collectWarnings(await readBack(damaged));
  check(original.some(isStructuralWarning), `before: ${original.join(' | ')}`);

  // Place names only, so the EXIF block and its maker notes are left alone and the write itself
  // has nothing to complain about.
  const places = buildPlaceTags({ city: 'Somewhere', country: 'Nowhere' });
  const written = await writeMetadataSpliced(runner, damaged, 'x.jpg', places);
  const after = await readBack(written.bytes);
  check(!verifyWrittenLocation(after, 'unchanged').ok, 'judged alone, the written file looks damaged');
  check(verifyWrittenLocation(after, 'unchanged', original).ok, 'compared with the original, it passes');
  check(same(scan(written.bytes), scan(damaged)), 'scan data identical');
  check((await nativeTags(written.bytes))['XMP:City'] === 'Somewhere', 'native ExifTool reads the city');

  // Adding coordinates rewrites EXIF, and ExifTool then says it cannot parse the notes it is
  // moving. Allowed only because it never could, and because it moved them intact.
  const moved = await writeMetadataSpliced(runner, damaged, 'x.jpg', TAGS);
  check(moved.warnings.some((line) => UNPARSED.test(line)), 'coordinates save, and the warning is reported');
  check(same(makerNoteBytes(moved.bytes), makerNoteBytes(damaged)), 'maker notes byte-identical');

  // With a repair printed first, the complaint is still seen.
  const both = tiffOf(damaged);
  swapFirstTwo(both, both.exif);
  const { warnings } = await writeMetadataSpliced(runner, new Uint8Array(both.bytes), 'x.jpg', TAGS);
  check(warnings.length === 2 && warnings.some((line) => UNPARSED.test(line)),
    'and is not hidden behind a repair');

  // Each half of the rule, taken away in turn from an otherwise real write.
  const refusal = (backend) => writeMetadataSpliced(backend, damaged, 'x.jpg', TAGS)
    .then(() => '', (error) => error.message);
  check(UNPARSED.test(await refusal({
    ...runner,
    write: async (input) => {
      const out = await runner.write(input);
      const data = Uint8Array.from(out.data);
      makerNoteBytes(data)[1000] ^= 1;
      return { ...out, data };
    },
  })), 'refused if one bit of the maker notes changed');
  check(UNPARSED.test(await refusal({
    ...runner, read: async () => ({ ok: true, data: '[{}]', message: undefined }),
  })), 'refused if the original did not already have unrecognised maker notes');
}

section('Several warnings on one file are all visible');
{
  // A wrecked maker-note entry count raises a whole list.
  const tiff = tiffOf(first);
  tiff.bytes.writeUInt16LE(0xffff, tiff.makerNote + 12);
  const damaged = new Uint8Array(tiff.bytes);

  const ours = collectWarnings(await readBack(damaged));
  const theirs = Object.entries(await nativeTags(damaged))
    .filter(([key]) => /:Warning$/.test(key)).map(([, value]) => value);
  check(ours.length > 1 && ours.length === theirs.length, `${ours.length} seen, native sees ${theirs.length}`);
  check(!verifyWrittenLocation(await readBack(damaged), 'unchanged', ours.slice(0, 1)).ok,
    'a new one listed after an old one is caught');
}

section('(d) Real photographs from other cameras');
{
  const others = (await listFixtures()).filter((file) => !fixtures.includes(file));
  // Sorted by what ExifTool says about them, so any camera's photograph can be dropped in.
  const unrecognised = [];
  const badPreview = [];
  for (const file of others) {
    const said = collectWarnings(await nativeTags(await readFile(file))).join();
    if (/Unrecognized MakerNotes/.test(said)) unrecognised.push(file);
    else if (/PreviewIFD/.test(said)) badPreview.push(file);
    else note(`${path.basename(file)}: neither kind, so not checked here`);
  }
  if (unrecognised.length === 0) note('No fixture with unrecognised maker notes — that rule was not run on a real file');
  if (badPreview.length === 0) note('No fixture with a damaged preview — that refusal was not run');

  for (const file of unrecognised) {
    const name = path.basename(file);
    const original = new Uint8Array(await readFile(file));
    const already = collectWarnings(await readBack(original));
    const intact = (bytes) => same(scan(bytes), scan(original))
      && same(makerNoteBytes(bytes), makerNoteBytes(original));

    const saved = await writeMetadataSpliced(runner, original, name, TAGS);
    check(intact(saved.bytes), `${name}: saves, picture and maker notes byte-identical`);
    check(saved.warnings.length === 2, `reported: ${saved.warnings.join(' | ')}`);
    check(same(await native(original, ['-b', '-ThumbnailImage']),
      await native(saved.bytes, ['-b', '-ThumbnailImage'])), 'ThumbnailImage byte-identical');
    check(located(await nativeTags(saved.bytes)), 'native ExifTool reads the new location');
    check(verifyWrittenLocation(await readBack(saved.bytes), WHERE, already).ok, 'the save check passes');

    // The copy is itself a photograph somebody may move or clear later.
    const cleared = await writeMetadataSpliced(runner, saved.bytes, name, buildClearLocationTags());
    check(intact(cleared.bytes) && verifyWrittenLocation(await readBack(cleared.bytes), null, already).ok,
      'and clearing it again works the same way');
  }

  for (const file of badPreview) {
    const refusal = await writeMetadataSpliced(runner, new Uint8Array(await readFile(file)), 'x.jpg', TAGS)
      .then(() => '', (error) => error.message);
    check(/preview image is damaged/.test(refusal), `${path.basename(file)}: still refused`);
  }
}

section('(e) Place names IPTC finds difficult');
{
  const CITY = 'Zürich — Höngg 東京';
  const COUNTRY = 'Côte d’Ivoire';
  const place = { city: CITY, country: COUNTRY };
  const name = async (bytes, where) => {
    const tags = { ...TAGS, ...await buildJpegPlaceTags(wrapper, bytes, 'x.jpg', where) };
    return writeMetadataSpliced(runner, bytes, 'x.jpg', tags);
  };
  /** A copy captioned by native ExifTool, standing for one another program wrote. */
  const captioned = async (...args) => {
    const file = path.join(temp, 'captioned.jpg');
    await writeFile(file, first);
    await run(exifToolPath(), ['-overwrite_original', ...args,
      '-IPTC:Caption-Abstract=Café crème', '-IPTC:Keywords=été', '-IPTC:City=Old', file]);
    return new Uint8Array(await readFile(file));
  };
  // `-G0:4` numbers copies by tag name across groups, so beside `XMP:City` this may be a "copy".
  const iptcCity = (tags) => Object.entries(tags).find(([key]) => /^IPTC:(Copy\d+:)?City$/.test(key))?.[1];
  const captions = (tags) => tags['IPTC:Caption-Abstract'] === 'Café crème' && tags['IPTC:Keywords'] === 'été';

  // Why the tags are not simply handed over: this ExifTool build has no Latin charset table.
  const naive = await writeMetadataSpliced(runner, first, 'x.jpg', buildPlaceTags(place))
    .then(() => 'saved', (error) => error.message);
  check(/Missing charset Latin/.test(naive), 'undeclared, ExifTool still refuses them');

  const plain = await name(first, place);
  let tags = await nativeTags(plain.bytes);
  check(iptcCity(tags) === CITY && tags['XMP:City'] === CITY, `no captions: IPTC and XMP both read ${iptcCity(tags)}`);
  check(tags['IPTC:Country-PrimaryLocationName'] === COUNTRY, `and ${tags['IPTC:Country-PrimaryLocationName']}`);
  check(same(scan(plain.bytes), scan(first)) && located(tags), 'picture identical, location right');
  check(verifyWrittenLocation(await readBack(plain.bytes), WHERE).ok, 'the save check passes');

  const latin = await captioned();
  check(iptcCity(await nativeTags(latin)) === 'Old', 'a captioned copy starts with another city in IPTC');
  tags = await nativeTags((await name(latin, place)).bytes);
  check(captions(tags), `Latin captions survive: ${tags['IPTC:Caption-Abstract']}`);
  check(tags['XMP:City'] === CITY && iptcCity(tags) === undefined, 'the name is in XMP, and no old city contradicts it');

  // The control: declaring UTF-8 regardless is the obvious fix, and this is what it does.
  tags = await nativeTags((await writeMetadataSpliced(runner, latin, 'x.jpg',
    { ...buildPlaceTags(place), 'IPTC:CodedCharacterSet': 'UTF8' })).bytes);
  check(!captions(tags), `declaring UTF-8 regardless would have given: ${tags['IPTC:Caption-Abstract']}`);

  tags = await nativeTags((await name(await captioned('-IPTC:CodedCharacterSet=UTF8'), place)).bytes);
  check(captions(tags) && iptcCity(tags) === CITY, 'UTF-8 captions survive, with the name beside them');

  const long = 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogoch';
  tags = await nativeTags((await name(first, { city: long })).bytes);
  check(tags['XMP:City'] === long && iptcCity(tags) === undefined, 'a name too long for IPTC is whole in XMP');
}

await rm(temp, { recursive: true, force: true });

section('Verdict');
note(`${checks} checks, ${failures} failures.`);
process.exit(failures > 0 ? 1 : 0);
