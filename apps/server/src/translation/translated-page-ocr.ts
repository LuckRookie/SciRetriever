/**
 * MuPDF script text for the redaction script (ADR 0083 §4.1, 2026-12-16):
 * the share of a page's text glyphs that are painted. A scan with an OCR layer
 * draws the words as an image and keeps the text invisible (render mode 3,
 * MuPDF's ignoreText); deleting that text removes nothing anyone sees, so such
 * a page has no text layer to delete.
 */
export const PAINTED_TEXT_SHARE_SCRIPT = `
function paintedTextShare(page) {
  var painted = 0;
  var hidden = 0;
  function glyphs(text) {
    var n = 0;
    text.walk({ showGlyph: function () { n++; } });
    return n;
  }
  try {
    page.run({
      fillText: function (t) { painted += glyphs(t); },
      strokeText: function (t) { painted += glyphs(t); },
      clipText: function (t) { painted += glyphs(t); },
      clipStrokeText: function (t) { painted += glyphs(t); },
      ignoreText: function (t) { hidden += glyphs(t); }
    }, Matrix.identity);
  } catch (_err) {
    return 1;
  }
  return painted + hidden === 0 ? 1 : painted / (painted + hidden);
}
`;
