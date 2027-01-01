import {defineConfig} from 'cf/config';

export default defineConfig({
  worker: {
    name: 'songri-pdf',
    compatibilityDate: '2025-01-01',
    workersDev: false,
    previewUrls: true,
    domains: ['pdf.songri.com'],
  },
});
