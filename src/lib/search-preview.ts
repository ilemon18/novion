export function bodyTerm(query: string, snippet: string) {
  const text = snippet.toLowerCase();
  let best = Infinity;
  let match = "";
  for (const token of query.match(/"[^"]*"|\S+/g) ?? []) {
    if (/^(title|path|in|folder|updated|before|after):/i.test(token)) continue;
    const term = token.replace(/^"|"$/g, "");
    const index = text.indexOf(term.toLowerCase());
    if (term && index >= 0 && index < best) {
      best = index;
      match = term;
    }
  }
  return match;
}
