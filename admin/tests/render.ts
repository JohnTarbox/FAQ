import { createSSRApp, onServerPrefetch } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { renderToString } from 'vue/server-renderer';

/**
 * Render a `<script setup>` component to HTML after `act` has used it. `act` gets
 * the component's own functions and refs, e.g. `(page) => page.openPreview(item)`.
 * onMounted hooks do not run, so `act` must also load any data the page needs.
 */
export async function renderAfter(component: any, act: (page: any) => unknown, props = {}): Promise<string> {
  const app = createSSRApp({
    ...component,
    setup(p: any, ctx: any) {
      const page = component.setup(p, ctx);
      onServerPrefetch(async () => { await act(page); });
      return page;
    },
  }, props);
  app.use(createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: {} }] }));
  return renderToString(app);
}
