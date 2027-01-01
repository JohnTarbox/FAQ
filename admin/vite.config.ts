import { defineConfig, type ProxyOptions } from 'vite';
import vue from '@vitejs/plugin-vue';

// Where `wrangler dev` serves the Worker (see [dev] in ../wrangler.toml).
const WORKER = 'http://localhost:8787';

/**
 * Dev server only. The Worker refuses admin writes whose Origin is not its own
 * (OPE-2037), and here pages come from :5173 while the API is on :8787. So a
 * request from this dev server's own pages is passed on with the Worker's
 * origin. Any other Origin is left alone and the Worker still refuses it.
 */
const toWorker: ProxyOptions = {
  target: WORKER,
  changeOrigin: true,
  configure(proxy) {
    proxy.on('proxyReq', (proxyReq, req) => {
      if (req.headers.origin === `http://${req.headers.host}`) proxyReq.setHeader('Origin', WORKER);
    });
  },
};

export default defineConfig({
  plugins: [vue()],
  base: '/admin/',
  build: {
    outDir: '../dist/admin',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': toWorker,
      '/auth': toWorker,
    },
  },
});
