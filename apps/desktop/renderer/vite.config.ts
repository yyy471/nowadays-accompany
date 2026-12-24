import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fontLicensePath = fileURLToPath(
  new URL('./src/assets/relationship-journal/FONTS-LICENSE.txt', import.meta.url),
);
const notoSansScLicensePath = fileURLToPath(
  new URL('./node_modules/@fontsource-variable/noto-sans-sc/LICENSE', import.meta.url),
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

function notoSansScFontLicense(): Plugin {
  return {
    name: 'noto-sans-sc-font-license',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'assets/fonts/NOTO-SANS-SC-OFL.txt',
        source: readFileSync(notoSansScLicensePath, 'utf8'),
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), relationshipJournalFontLicense(), notoSansScFontLicense()],
  build: {
    target: 'chrome128',
    assetsInlineLimit(filePath) {
      if (/\.(woff2?|ttf|otf)$/i.test(filePath)) return false;
      if (filePath.replaceAll('\\', '/').includes('/assets/textures/')) return false;
      return undefined;
    },
  },
});
