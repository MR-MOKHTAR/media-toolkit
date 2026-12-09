/**
 * Turns an updater `notes` body into a short list of readable changes.
 *
 * Release bodies are GitHub markdown: a boilerplate first line, "## What's
 * Changed" headings, "* Title by @user in https://…/pull/12" bullets and a
 * "**Full Changelog**: …" footer. Only the change titles mean anything to the
 * user, so everything else is dropped. An empty result means "nothing worth
 * showing" and the caller hides the section.
 */
const BOILERPLATE = [
  /^see the assets to download/i,
  /^full changelog/i,
  /^new contributors?$/i,
  /made (?:their|his|her) first contribution/i,
];

function cleanLine(raw: string): string {
  return (
    raw
      // Bullet / numbered-list markers.
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "")
      // [text](url) -> text
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // GitHub's generated "by @user in https://…" suffix.
      .replace(/\s+by\s+@[\w-]+(?:\s+in\s+\S+)?\s*$/i, "")
      // Bare links left over anywhere.
      .replace(/https?:\/\/\S+/g, "")
      // Emphasis and inline code markers.
      .replace(/(\*\*|__|`)/g, "")
      .replace(/\s{2,}/g, " ")
      .trim()
      .replace(/[:\s]+$/, "")
  );
}

export function releaseNoteItems(body: string | null | undefined): string[] {
  if (!body?.trim()) return [];
  const items: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^#{1,6}\s/.test(line) || /^[-=*_]{3,}$/.test(line)) continue;
    const text = cleanLine(line);
    if (!text || BOILERPLATE.some((pattern) => pattern.test(text))) continue;
    if (!items.includes(text)) items.push(text);
  }
  return items;
}
