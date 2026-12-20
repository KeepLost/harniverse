interface TextOutput {
  write(value: string): unknown
}

/** Process streams the runner writes its document and its diagnostics to; tests replace them with captures. */
export const internals: { stdout: TextOutput; stderr: TextOutput } = {
  stdout: process.stdout,
  stderr: process.stderr,
}
