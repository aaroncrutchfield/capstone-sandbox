// Splits text into words for every helper here. Commas and any whitespace split; empty words are dropped.
// splitWords: the words of a string, split on runs of whitespace or commas
export function splitWords(text) {
  return text.split(/[\s,]+/).filter(Boolean);
}
