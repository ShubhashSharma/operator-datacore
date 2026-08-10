/**
 * A (profile, date) is complete only when it appears in EVERY requested
 * product's set. Pure so it's unit-testable without a database (and without
 * importing the ads-ingest CLI, which runs main() on import).
 */
export function completedFromProductSets(productSets: Set<string>[]): Set<string> {
  if (productSets.length === 0) return new Set();
  const [first, ...rest] = productSets;
  const completed = new Set<string>();
  for (const key of first!) {
    if (rest.every((s) => s.has(key))) completed.add(key);
  }
  return completed;
}
