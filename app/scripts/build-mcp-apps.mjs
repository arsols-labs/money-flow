import { readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');

const ENTRIES = [
  { name: 'app', maxBytes: 2250 * 1024, maxGzipBytes: 700 * 1024 },
  { name: 'write-confirm', maxBytes: 800 * 1024, maxGzipBytes: 250 * 1024 },
];

const FORBIDDEN_PATTERNS = [
  { label: 'external script tag', re: /<script\b[^>]*\bsrc\s*=/i },
  { label: 'external stylesheet link', re: /<link\b[^>]*\brel\s*=\s*["']stylesheet["']/i },
  { label: 'Google Fonts stylesheet URL', re: /fonts\.googleapis\.com/i },
  { label: 'Google Fonts static URL', re: /fonts\.gstatic\.com/i },
  { label: 'SheetJS / xlsx bundle leak', re: /sheetjs/i },
  { label: 'unpdf bundle leak', re: /\bunpdf\b/i },
  { label: 'pdfjs-dist bundle leak', re: /pdfjs-dist/i },
  { label: 'statically bundled non-en locale dictionary', re: /Основная навигация/ },
];

for (const entry of ENTRIES) {
  const res = spawnSync(
    process.execPath,
    ['./node_modules/vite/bin/vite.js', 'build', '--config', 'vite.mcp.config.ts'],
    {
      cwd: appDir,
      stdio: 'inherit',
      env: { ...process.env, MCP_APP_ENTRY: entry.name },
    },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  const outFile = path.join(appDir, 'dist', 'client', 'mcp-apps', `${entry.name}.html`);
  const stat = statSync(outFile);
  const html = readFileSync(outFile, 'utf8');

  if (stat.size === 0) {
    throw new Error(`MCP App bundle is empty: ${outFile}`);
  }
  if (stat.size > entry.maxBytes) {
    throw new Error(
      `MCP App bundle ${entry.name}.html exceeds budget: ${stat.size} bytes > ${entry.maxBytes} bytes`,
    );
  }
  const gzipBytes = gzipSync(html).byteLength;
  if (gzipBytes > entry.maxGzipBytes) {
    throw new Error(
      `MCP App bundle ${entry.name}.html exceeds gzip budget: ${gzipBytes} bytes > ${entry.maxGzipBytes} bytes`,
    );
  }

  for (const check of FORBIDDEN_PATTERNS) {
    if (check.re.test(html)) {
      throw new Error(`MCP App bundle ${entry.name}.html failed guard (${check.label})`);
    }
  }

  console.log(
    `[build-mcp-apps] ${entry.name}.html: ${(stat.size / 1024).toFixed(1)} KB raw / ${(gzipBytes / 1024).toFixed(1)} KB gzip (budgets ${(entry.maxBytes / 1024).toFixed(0)} KB / ${(entry.maxGzipBytes / 1024).toFixed(0)} KB) — OK`,
  );
}
