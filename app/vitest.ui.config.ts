import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'happy-dom',
    include: ['test/ui-components/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/ui-components/setup.ts'],
  },
});
