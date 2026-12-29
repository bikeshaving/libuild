/**
 * `libuild test -t <pattern>`: register only the tests whose full name
 * matches. The filter is applied by libuild's own describe/test wrappers at
 * registration, so it means the same thing on bun, node, deno and in
 * browsers, rather than whatever each runtime's own name flag does.
 *
 * The pattern reaches a test process as LIBUILD_TEST_NAME_PATTERN (bun, node,
 * deno) or as globalThis.__LIBUILD_TEST_NAME_PATTERN__, set by the browser
 * page before the bundle loads.
 */

export const TEST_NAME_PATTERN_ENV = "LIBUILD_TEST_NAME_PATTERN";

let cached: RegExp | null | undefined;

/** The run's name pattern, or null when every test runs. */
export function testNameFilter(): RegExp | null {
  if (cached !== undefined) return cached;
  const fromPage = (globalThis as any).__LIBUILD_TEST_NAME_PATTERN__;
  const fromEnv = typeof process !== "undefined" ? process.env?.[TEST_NAME_PATTERN_ENV] : undefined;
  const source = typeof fromPage === "string" ? fromPage : fromEnv;
  cached = source ? new RegExp(source) : null;
  return cached;
}

/**
 * Whether a test with these names (describe names, then its own) runs. The
 * full name is tried as libuild prints it ("suite > test") and as bun's -t
 * sees it ("suite test"), so a pattern written for either matches.
 */
export function testNameMatches(filter: RegExp, names: string[]): boolean {
  return filter.test(names.join(" > ")) || filter.test(names.join(" "));
}
