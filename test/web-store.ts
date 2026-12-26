import { registerHooks } from 'node:module';

// A page reload gives the whole store a fresh module cache. Relative imports do not
// inherit the entry point's query, so carry it through the store's local imports.
let loads = 0;
export async function freshStore() {
  const page = `?page=${++loads}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (context.parentURL?.endsWith(page) && specifier.startsWith('./')) return { ...result, url: result.url + page };
      return result;
    },
  });
  try {
    return await import(new URL('../web/lib/store.js' + page, import.meta.url).href);
  } finally {
    hooks.deregister();
  }
}
