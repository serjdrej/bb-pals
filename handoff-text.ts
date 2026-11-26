export const handoffLimits = { title: 200, comment: 2_000, quote: 6_000, selectedText: 6_000, bytes: 32 * 1024 };

export function normalizeHandoffLines(text: string) {
  return text.replace(/\r\n?/g, '\n');
}

export function sanitizeHandoffText(text: string) {
  return normalizeHandoffLines(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, '');
}

export function handoffComment(text: string) {
  return sanitizeHandoffText(text).trim();
}

export function fitsCodePoints(text: string, limit: number) {
  for (const _ of text) if (--limit < 0) return false;
  return true;
}
