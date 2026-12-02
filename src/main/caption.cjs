'use strict';
// Contenteditable/Lexical may expose a paragraph as two line breaks and
// NBSP as a space. Keep word boundaries, punctuation, accents and emoji.
function comparableCaption(value) {
  return String(value ?? '').normalize('NFC').replace(/[\u00a0\u202f]/g, ' ')
    .replace(/\r\n?/g, '\n').replace(/[ \t\n]+/g, ' ').trim();
}
function captionsMatch(actual, expected) { return comparableCaption(actual) === comparableCaption(expected); }
module.exports = {comparableCaption, captionsMatch};
