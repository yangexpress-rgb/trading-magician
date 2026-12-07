/** Where a schema problem is, in words: "Block 1, exits", "Entry leg 2, option". */
export function issueWhere(key: string): string {
  const parts = key.split('.').filter((p) => p !== '');
  const words: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string;
    const next = parts[i + 1];
    const n = next !== undefined && /^\d+$/.test(next) ? Number(next) + 1 : undefined;
    if (p === 'blocks' && n !== undefined) {
      words.splice(words.length - (words.at(-1) === 'process' ? 1 : 0), 1, `Block ${n}`);
      i++;
    } else if (p === 'orders' && n !== undefined) {
      const phase = words.at(-1) === 'exit' ? 'Exit' : 'Entry';
      if (words.at(-1) === 'entry' || words.at(-1) === 'exit') words.pop();
      words.push(`${phase} leg ${n}`);
      i++;
    } else if (/^\d+$/.test(p)) {
      words.push(`item ${Number(p) + 1}`);
    } else {
      words.push(p);
    }
  }
  return words.length > 0 ? words.join(', ') : 'The strategy';
}
