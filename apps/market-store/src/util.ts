/** A value the code just made sure is there; throws (a bug) if it is not. */
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

/**
 * Splits rows into parts for multi-row INSERTs, in few different sizes: full parts of `max`, then
 * the rest in powers of two. The driver prepares one statement for each number of rows and the
 * connection keeps every one of them until it closes. With a part of any size a long download made
 * up to `max` statements per table on each connection: about 7 GB of memory each (N872).
 */
export function insertParts<T>(rows: readonly T[], max: number): T[][] {
  const parts: T[][] = [];
  let at = 0;
  while (rows.length - at >= max) {
    parts.push(rows.slice(at, at + max));
    at += max;
  }
  while (at < rows.length) {
    const size = 2 ** Math.floor(Math.log2(rows.length - at));
    parts.push(rows.slice(at, at + size));
    at += size;
  }
  return parts;
}
