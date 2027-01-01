// Anchored, case-sensitive matching. Literal segments are consumed in order
// without compiling user patterns to a backtracking regular expression.
export function matchesPattern(pattern, value) {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const parts = pattern.split('*');
  const prefix = parts[0], suffix = parts.at(-1);
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
  const end = value.length - suffix.length;
  let offset = prefix.length;
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i]) continue;
    const index = value.indexOf(parts[i], offset);
    if (index < 0 || /[\r\n\u2028\u2029]/.test(value.slice(offset, index))) return false;
    offset = index + parts[i].length;
  }
  return offset <= end && !/[\r\n\u2028\u2029]/.test(value.slice(offset, end));
}

export function matchesAny(patterns, value) {
  return patterns.some((pattern) => matchesPattern(pattern, value));
}
