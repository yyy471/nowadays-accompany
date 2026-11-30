import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fontLicensePath = fileURLToPath(
  new URL('./src/assets/relationship-journal/FONTS-LICENSE.txt', import.meta.url),
);

function relationshipJournalFontLicense(): Plugin {
  return {
    name: 'relationship-journal-font-license',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'assets/relationship-journal/FONTS-LICENSE.txt',
        source: readFileSync(fontLicensePath, 'utf8'),
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), relationshipJournalFontLicense()],
  build: { target: 'chrome128' },
});
