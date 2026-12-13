// Spoken filler words in dictated text (issue 35). Pure, so the tests can load it.
/**
 * Issue 35: drop spoken filler words ("um", "er", …) standing on their own, not inside other words,
 * and tidy the spaces and commas they leave behind.
 */
const FILLERS = /(^|[\s,.;:!?])(?:u+m+|u+h+m*|e+r+m*|a+h+|h+m+|m{2,})(?=$|[\s,.;:!?])[,]?/giu;
export function dropFillers(text) {
  let t = String(text ?? '');
  for (let i = 0; i < 3; i++) t = t.replace(FILLERS, '$1'); // runs like "um er um"
  return t.replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])\s*(?=[,.;:!?])/g, '').replace(/^[\s,.;:!?]+/, '').replace(/\s{2,}/g, ' ').trimEnd();
}
