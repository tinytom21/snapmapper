import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { BatchRun, BatchRunner } from '../src/exiftool-batch.ts';
import type { MetadataBackend } from '../src/exiftool.ts';
import { createRunnerBackend } from '../src/runner-backend.ts';

const unused: MetadataBackend = {
  write: async () => { throw new Error('the wrapper must not be used to write'); },
  read: async () => ({ ok: true, data: 'from the fallback', message: undefined }),
};

function runner(
  answer: Partial<BatchRun> & { file?: Uint8Array },
  seen: { args?: readonly string[] } = {},
): BatchRunner {
  return {
    async run(files, args, outputs) {
      seen.args = args;
      return {
        stdout: '    1 image files created\n',
        stderr: answer.stderr ?? '',
        paths: files.map((file) => `/0_${file.name}`),
        exitCode: 'exitCode' in answer ? answer.exitCode : 0,
        produced: new Map(answer.file ? [[outputs?.[0] as string, answer.file]] : []),
      };
    },
  };
}

const input = {
  bytes: new Uint8Array([1]),
  name: 'x.jpg',
  args: ['-n'],
  tags: { 'IPTC:City': 'Zürich', 'EXIF:GPSLatitude': '' },
};

describe('createRunnerBackend', () => {
  it('returns the file together with the warnings and the exit code', async () => {
    const seen: { args?: readonly string[] } = {};
    const file = new Uint8Array([2, 3]);
    const result = await createRunnerBackend(
      runner({ file, stderr: 'Warning: x\n' }, seen), unused,
    ).write(input);

    assert.deepEqual(result, { ok: true, data: file, message: 'Warning: x\n', exitCode: 0 });
    // The wrapper's order, plus -a so that no warning is hidden behind the first.
    assert.deepEqual(seen.args?.slice(0, 5), [
      '-n', '-a', '-IPTC:City=Zürich', '-EXIF:GPSLatitude=', '-o',
    ]);
  });

  it('treats a missing exit code as a failure', async () => {
    const result = await createRunnerBackend(
      runner({ file: new Uint8Array([2]), exitCode: undefined }), unused,
    ).write(input);
    assert.equal(result.exitCode, 1);
    assert.equal(result.ok, false);
  });

  it('reads through the fallback', async () => {
    const result = await createRunnerBackend(runner({}), unused).read(input);
    assert.equal(result.data, 'from the fallback');
  });
});
