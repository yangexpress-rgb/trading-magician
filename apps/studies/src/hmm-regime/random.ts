/** mulberry32: a small seeded generator, so every start, cut date and shift can be drawn again. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** `count` different whole numbers in [from, to], in the order drawn. */
export function drawDistinct(random: () => number, from: number, to: number, count: number) {
  if (to - from + 1 < count) throw new Error(`Cannot draw ${count} numbers from ${from} to ${to}`);
  const seen = new Set<number>();
  while (seen.size < count) seen.add(from + Math.floor(random() * (to - from + 1)));
  return [...seen];
}
