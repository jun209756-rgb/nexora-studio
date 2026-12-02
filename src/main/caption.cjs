'use strict';
// Contenteditable/Lexical may expose a paragraph as two line breaks and
// NBSP as a space. Keep word boundaries, punctuation, accents and emoji.
function comparableCaption(value) {
  return String(value ?? '').normalize('NFC').replace(/[\u00a0\u202f]/g, ' ')
    .replace(/\r\n?/g, '\n').replace(/[ \t\n]+/g, ' ').trim();
}
function captionsMatch(actual, expected) { return comparableCaption(actual) === comparableCaption(expected); }

// Facebook feeds frequently truncate long post captions (~150-250 chars) with
// a trailing "... See more" / "… 查看更多" / "… Prikaži više" toggle.
// For published-post verification (where author, target group/page, and fresh
// post identity are also verified), accept either an exact match or a strict
// verbatim prefix (>= 40 chars) once Facebook's truncation suffix is removed.
const SEE_MORE_SUFFIX_RE = /(?:\.{2,3}|…)?\s*(?:See\s+more|Show\s+more|Read\s+more|查看更多|展開|展开|顯示更多|显示更多|閱讀更多|阅读更多|Prikaži\s+više|Прикажи\s+више|Види\s+више|Vidi\s+više|Вижте\s+още|Mehr\s+anzeigen|Voir\s+plus|Ver\s+más)\s*$/iu;
const TRAILING_ELLIPSIS_RE = /(?:\.{3}|…)\s*$/u;

function stripFeedTruncationSuffix(value) {
  const norm = comparableCaption(value);
  if (!norm) return {text: '', truncated: false};
  let text = norm;
  let truncated = false;
  const withoutSeeMore = text.replace(SEE_MORE_SUFFIX_RE, '').trim();
  if (withoutSeeMore !== text) {
    text = withoutSeeMore;
    truncated = true;
  }
  const withoutEllipsis = text.replace(TRAILING_ELLIPSIS_RE, '').trim();
  if (withoutEllipsis !== text) {
    text = withoutEllipsis;
    truncated = true;
  }
  return {text, truncated};
}

function captionsMatchForPublished(actual, expected) {
  const expectedNorm = comparableCaption(expected);
  if (!expectedNorm) return false;
  const actualNorm = comparableCaption(actual);
  if (!actualNorm) return false;
  if (actualNorm === expectedNorm) return true;
  const {text: cleaned, truncated} = stripFeedTruncationSuffix(actualNorm);
  if (!cleaned) return false;
  if (cleaned === expectedNorm) return true;
  if (cleaned.length < 40 || cleaned.length >= expectedNorm.length) return false;
  if (!expectedNorm.startsWith(cleaned)) return false;
  if (truncated) return true;
  return cleaned.length >= Math.min(80, Math.floor(expectedNorm.length * 0.45));
}

module.exports = {comparableCaption, captionsMatch, captionsMatchForPublished, stripFeedTruncationSuffix};
