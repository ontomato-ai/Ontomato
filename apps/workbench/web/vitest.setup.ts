/*
 * happy-dom@20.14.3 overrides `Element.prototype.toString()` to return `this.outerHTML`
 * (Element.js:787) instead of inheriting `Node.prototype.toString()` (`[object ${constructor.name}]`)
 * as required by DOM/WebIDL and implemented by real browsers and jsdom.
 *
 * Element Plus overlays/tooltips/selects depend on `@sxzz/popperjs-es`, whose `getWindow(node)`
 * calls `node.toString() !== '[object Window]'` while walking every ancestor up to `document.body`.
 * With happy-dom's override, a single drawer/list mount triggers thousands of full-subtree
 * `HTMLSerializer.serializeToString` calls and stalls the event loop for 500-1000ms+.
 *
 * Restore the standard `Node.prototype.toString` on `Element.prototype` (preserving
 * `HTMLAnchorElement.prototype.toString()` returning `href`). Verified by `vitest-setup.test.ts`.
 */
if (typeof Element !== "undefined" && typeof Node !== "undefined" && Element.prototype.toString !== Node.prototype.toString) {
  Element.prototype.toString = Node.prototype.toString;
}
