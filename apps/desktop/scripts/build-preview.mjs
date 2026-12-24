import path from 'node:path';
import { build } from 'vite';

export async function buildPreview(root, output) {
  return build({
    configFile: false, root, logLevel: 'warn',
    build: {
      lib: { entry: path.join(root, 'src/preview/decoder.ts'), formats: ['es'], fileName: () => 'preview.js' },
      outDir: path.join(output, 'renderer'), emptyOutDir: false, target: 'es2023', sourcemap: false,
    },
  });
}
