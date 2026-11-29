import { defineConfig } from 'vitest/config';
import { UNIT_TEST_FILES } from './test/unit-test-files.mjs';

export default defineConfig({
  test: {
    environment: 'node',
    include: UNIT_TEST_FILES,
  },
});
