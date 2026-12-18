export interface TocHeading {
  level: 1 | 2 | 3;
  id: string;
  text: string;
}

export function slugifyHeading(text: string): string {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'section';
}

export function extractMarkdownToc(markdown: string): TocHeading[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const items: TocHeading[] = [];
  const slugCount = new Map<string, number>();
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,3})\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 1 | 2 | 3;
    const text = match[2].trim();
    if (!text) continue;
    const base = slugifyHeading(text);
    const seen = slugCount.get(base) ?? 0;
    slugCount.set(base, seen + 1);
    const id = seen === 0 ? base : `${base}-${seen + 1}`;
    items.push({ level, id, text });
  }
  return items;
}
