// Names and words that come from outside this program (a printer's model, its announced name, a
// queue's name) end up in a report that an AI assistant reads. They are kept short and on one
// line, so a device cannot smuggle a paragraph of "instructions" into the report through its name.

// Control characters, line and paragraph separators, zero-width and text-direction marks.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;

/** One line of plain text, trimmed and cut to `max` characters. Never returns null. */
export function cleanText(value, max = 64) {
  const s = String(value ?? "")
    .replace(INVISIBLE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}\u2026` : s;
}

/** The same, or null when nothing is left. */
export const cleanOrNull = (value, max = 64) => cleanText(value, max) || null;

/** A status keyword as printers send it ("media-empty-error"), or null if it does not look like one. */
export const cleanKeyword = (value) => {
  const s = String(value ?? "").toLowerCase();
  return /^[a-z0-9][a-z0-9.-]{0,59}$/.test(s) ? s : null;
};

/** A list of status keywords: only well-formed ones, at most `max`. */
export const cleanKeywords = (values, max = 12) => (values || []).map(cleanKeyword).filter(Boolean).slice(0, max);
