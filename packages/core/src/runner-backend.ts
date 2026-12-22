/**
 * `MetadataBackend` whose writes go through a `BatchRunner` instead of the wrapper.
 *
 * `@uswriting/exiftool` throws away the output file whenever ExifTool prints anything to stderr,
 * even on exit code 0 — so a photograph ExifTool had just repaired and written correctly could not
 * be saved at all. The runner hands back the file, the stderr and the exit code together, and
 * `writeMetadataSpliced` judges all three.
 *
 * The arguments are the wrapper's, in the wrapper's order (args, `-TAG=value`, `-o`, input), and
 * the output keeps its `.tmp` extension, so the bytes are the same ones it would have produced.
 * Proved by `spike/src/warning-write.mjs`.
 */

import type { BackendInput, BackendResult, MetadataBackend } from './exiftool.ts';
import type { BatchRunner } from './exiftool-batch.ts';

const OUTPUT = '/snapmapper-write.tmp';

export function createRunnerBackend(
  runner: BatchRunner,
  fallback: MetadataBackend,
): MetadataBackend {
  return {
    async write(input: BackendInput): Promise<BackendResult> {
      const tags = Object.entries(input.tags ?? {}).map(([tag, value]) => `-${tag}=${value}`);

      const run = await runner.run(
        [{ name: input.name, bytes: input.bytes }],
        // `-a` is load-bearing: without it ExifTool prints only the *first* warning, and a
        // harmless repair would hide a maker-note complaint behind it. It changes no bytes.
        [...input.args, '-a', ...tags, '-o', OUTPUT],
        [OUTPUT],
      );

      const data = run.produced?.get(OUTPUT);
      // No exit code means nobody can say it worked.
      const exitCode = run.exitCode ?? 1;

      return {
        ok: exitCode === 0 && data !== undefined,
        data,
        message: run.stderr.trim() === '' ? undefined : run.stderr,
        exitCode,
      };
    },

    read: (input) => fallback.read(input),
  };
}
