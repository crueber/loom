/* Test-only module resolver.
 *
 * The browser resolves bare "loom/<name>" specifiers through the import map
 * that cmd/loom injects into index.html. Node has no such map, so tests
 * register a synchronous resolve hook that maps the same specifier shape to
 * the real file under web/js/. No copies, no bundler: the tests import the
 * exact bytes the server ships.
 *
 * Requires Node >= 22.15 (module.registerHooks).
 *
 * Usage: node --import ./tests/js/resolve.mjs --test tests/js/*.test.js
 */
import { registerHooks } from 'node:module';

const WEB_JS = new URL('../../web/js/', import.meta.url);
const BARE = /^loom\/([A-Za-z0-9_-]+)$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const m = BARE.exec(specifier);
    if (m) return nextResolve(new URL(m[1] + '.js', WEB_JS).href, context);
    return nextResolve(specifier, context);
  },
});
