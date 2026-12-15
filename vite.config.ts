import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { BUILT_IN_SOUNDS } from './src/lib/sounds.ts';
import { SPEAKER_PAGE_PATHS } from './src/lib/sync/protocol.ts';

function offlineShell(server: boolean): Plugin {
  let base = '/';
  return {
    name: 'music-chime-offline-shell',
    apply: 'build',
    configResolved(config) { base = config.base; },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const worker = readFileSync(new URL('./service-worker.js', import.meta.url), 'utf8');
        const publicFiles = [
          '/manifest.webmanifest', '/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png',
          ...BUILT_IN_SOUNDS.map(sound => sound.src),
        ];
        const files = Object.keys(bundle).filter(name => name.startsWith('assets/')).map(name => `/${name}`);
        const hash = createHash('sha256').update(worker).update(JSON.stringify(files)).update(base);
        const html = bundle['index.html'];
        if (html?.type === 'asset') {
          hash.update(html.source);
          if (server) this.emitFile({ type: 'asset', fileName: 'speaker.html', source: html.source });
        }
        for (const file of publicFiles) {
          const source = readFileSync(new URL('./public' + file, import.meta.url));
          hash.update(source);
          if (!server) this.emitFile({ type: 'asset', fileName: file.slice(1), source });
        }
        const version = hash.digest('hex').slice(0, 16);
        const config = JSON.stringify({ version, base, shell: ['/', ...files, ...publicFiles].map(path => base + path.slice(1)), speakerPaths: server ? SPEAKER_PAGE_PATHS : [] });
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: `const config = ${config};\n${worker}` });
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  build: {
    copyPublicDir: mode === 'server',
    // Keep the production bundle and media queries compatible with iPadOS 15.
    target: ['chrome111', 'edge111', 'firefox114', 'safari15.4', 'ios15.4'],
    cssTarget: ['safari15.4', 'ios15.4'],
  },
  plugins: [react(), offlineShell(mode === 'server')],
}));
