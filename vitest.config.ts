import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // vitest's default file list: every *.test.ts outside node_modules, so a
    // folder of tests can't drop out of the run by a typo in a pattern.
    environment: 'node',
    // Each test file runs in its own child process, not a worker thread, so a
    // time zone set by one file can't reach another. vitest runs the setup
    // file again before every test file.
    pool: 'forks',
    isolate: true,
    setupFiles: ['test/setup.ts'],
  },
});
