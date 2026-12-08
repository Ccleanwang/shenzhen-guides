import { defineConfig } from 'vite';
import { cpSync } from 'node:fs';
import { globSync } from 'node:fs';

const entries = ['index.html', ...globSync('*/*/index.html'), ...globSync('*/index.html')].filter(path => !/^(docs|node_modules)[\\/]/.test(path));
export default defineConfig({
  base: './',
  build: { outDir: 'docs', target: 'es2022', rollupOptions: { input: entries } },
  plugins: [{
    name: 'trip-files',
    writeBundle() {
      for (const folder of ['data', 'images']) {
        for (const path of globSync(`*/*/${folder}`, { exclude: ['docs', 'node_modules', '.git'] })) {
          cpSync(path, `docs/${path}`, { recursive: true });
        }
      }
    }
  }]
});
