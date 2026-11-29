import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = process.env.MCP_APP_ENTRY || 'app';

if (entry !== 'app' && entry !== 'write-confirm') {
  throw new Error(`Invalid MCP_APP_ENTRY: ${entry}. Expected "app" or "write-confirm".`);
}

function stripGoogleFontsPlugin() {
  return {
    name: 'strip-google-fonts-for-mcp-apps',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?')[0] ?? id;
      if (!file.endsWith('.css')) return null;
      const cleaned = code.replace(
        /@import\s+url\(\s*['"]https:\/\/fonts\.googleapis\.com[^)]*\)\s*;?\s*/gi,
        '',
      );
      return cleaned === code ? null : { code: cleaned, map: null };
    },
  };
}

function lazyNonEnLocalesPlugin() {
  return {
    name: 'lazy-non-en-locales-for-mcp-apps',
    enforce: 'pre' as const,
    load(id: string) {
      const normalized = (id.split('?')[0] ?? id).replace(/\\/g, '/');
      if (/\/src\/ui\/locales\/(ru|de|fr|es|pt|sr)\.json$/.test(normalized)) {
        return '{}';
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [stripGoogleFontsPlugin(), lazyNonEnLocalesPlugin(), react(), viteSingleFile()],
  publicDir: false,
  build: {
    outDir: 'dist/client',
    emptyOutDir: false,
    cssCodeSplit: false,
    assetsInlineLimit: 1024 * 1024,
    rollupOptions: {
      input: path.resolve(__dirname, `mcp-apps/${entry}.html`),
    },
  },
});
