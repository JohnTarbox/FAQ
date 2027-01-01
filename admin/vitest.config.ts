import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

// Renders the real pages to HTML in plain node (Vue's server renderer), so no
// browser or DOM library is needed. vitest itself comes from the repo root.
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
