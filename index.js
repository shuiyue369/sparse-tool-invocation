/**
 * Compatibility alias. The bundle entry moved to `entry.js` when the query tool
 * gained on-demand loading; this re-export keeps an already resolved
 * `index.js` URL (cached HMR import, stale tooling) loadable.
 */
export { name, inject, apply } from './entry.js'
