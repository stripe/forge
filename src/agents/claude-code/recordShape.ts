/**
 * True if the record has exactly these own keys, no more and no fewer.
 *
 * @param expected - Each key once; a repeated key throws off the count.
 */
export function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

/**
 * The value as a record if it's a plain object, else undefined.
 *
 * @remarks Arrays, null and class instances aren't plain objects; an object with a null prototype is.
 */
export function plainRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  return value as Record<string, unknown>;
}
