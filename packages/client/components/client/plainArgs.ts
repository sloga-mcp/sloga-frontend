/**
 * Arguments for the Electron shell as plain data.
 *
 * The Linux and macOS app hands every argument through Electron's context
 * bridge, which copies it the way `structuredClone` does. A Solid store hands
 * out proxies for its objects and arrays, and a proxy can't be copied: the
 * whole call is refused with "An object could not be cloned". The other
 * shells turn the arguments into JSON, which reads a proxy like any object.
 *
 * So plain objects and arrays are copied here, however deep. Bytes, blobs and
 * every other kind of value are passed on untouched: a store never wraps
 * them, and the bridge can copy them.
 *
 * Imports nothing, so the spec runs it as it is.
 */
export function plainCopy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(plainCopy) as T;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, plainCopy(inner)]),
  ) as T;
}
