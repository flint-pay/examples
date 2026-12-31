/** A link to a Flint page, marked as coming from this repository. Flint counts sign-ups by it. */
export function withRef(url) {
  const at = url.indexOf('#');
  const [page, fragment] = at < 0 ? [url, ''] : [url.slice(0, at), url.slice(at)];
  return `${page}?ref=github-examples${fragment}`;
}
