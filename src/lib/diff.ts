export interface DiffLine {
  type: 'equal' | 'added' | 'removed';
  text: string;
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = (oldText || '').split('\n');
  const b = (newText || '').split('\n');

  // Guardrail for very large notes to keep O(N*M) DP fast in UI
  if (a.length * b.length > 40_000) {
    const out: DiffLine[] = [];
    a.forEach((line) => out.push({ type: 'removed', text: line }));
    b.forEach((line) => out.push({ type: 'added', text: line }));
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = 1 + dp[i + 1][j + 1];
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      diff.push({ type: 'equal', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      diff.push({ type: 'removed', text: a[i] });
      i += 1;
    } else {
      diff.push({ type: 'added', text: b[j] });
      j += 1;
    }
  }

  while (i < m) {
    diff.push({ type: 'removed', text: a[i] });
    i += 1;
  }
  while (j < n) {
    diff.push({ type: 'added', text: b[j] });
    j += 1;
  }

  return diff;
}
