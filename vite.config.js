import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(process.cwd(), 'index.html'),
        admin: resolve(process.cwd(), 'admin.html'),
        staff: resolve(process.cwd(), 'staff.html'),
        uploadDocuments: resolve(process.cwd(), 'upload-documents.html')
      }
    }
  }
});
