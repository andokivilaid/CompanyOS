import { fileURLToPath } from 'node:url';

// Direct `bun test` has no suite build. Keep the same argv shape for callers
// whether they run the source checkout or the runner's private executable.
export const sourceCommand = [process.execPath, fileURLToPath(new URL('../../index.ts', import.meta.url))];
const executable = process.env.KORTIX_TEST_CLI;
export const cliCommand = executable ? [executable] : sourceCommand;

// Binary-specific tests can also run directly, without the package runner.
export async function compiledCli(outfile: string) {
  if (executable) return executable;
  await Bun.build({
    entrypoints: [sourceCommand[1]],
    compile: { outfile },
    target: 'bun',
    format: 'esm',
    bytecode: true,
    bytecodeDepth: 0,
    minify: { whitespace: true },
  });
  return outfile;
}
