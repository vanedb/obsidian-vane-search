const PREVIEW_LEN = 140;

/**
 * Strips leading YAML frontmatter and a leading markdown heading, then collapses whitespace and
 * truncates. Line endings may be LF or CRLF: a vault synced from Windows keeps `\r\n`, and
 * frontmatter that is not stripped shows its keys in the search results. A cut preview ends at a
 * word boundary with an ellipsis; text without spaces is cut at the limit.
 */
export function extractPreview(raw: string): string {
  const body = raw.replace(/^---\r?\n(?:[\s\S]*?\r?\n)??---(\r?\n|$)/, '');
  const withoutHeading = body.replace(/^\s*#{1,6}\s+.*(\r?\n|$)/, '');
  const text = withoutHeading.replace(/\s+/g, ' ').trim();
  if (text.length <= PREVIEW_LEN) return text;
  const cut = text.slice(0, PREVIEW_LEN);
  const space = text[PREVIEW_LEN] === ' ' ? PREVIEW_LEN : cut.lastIndexOf(' ');
  if (space > PREVIEW_LEN / 2) return `${cut.slice(0, space)}…`;
  return `${cut.replace(/[\ud800-\udbff]$/, '')}…`; // never half an emoji
}
