import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  TranslatedPageBox,
  TranslatedPageMarkerInk,
  TranslatedPageStatus,
} from "@sciretriever/contracts";
import type { MupdfRuntime } from "../proofread/mupdf.js";

/** Maximum pages processed in one `mutool run` extraction batch. */
const EXTRACT_BATCH_SIZE = 80;
const MUPDF_TIMEOUT_MS = 180_000;

export interface ExtractedPdfChar {
  readonly c: string;
  readonly box: TranslatedPageBox;
  readonly ox: number;
  readonly oy: number;
  readonly size: number;
  readonly font: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly serif?: boolean;
  readonly color: string;
  readonly math: boolean;
}

export interface ExtractedPdfLine {
  readonly bbox: TranslatedPageBox;
  readonly tight: TranslatedPageBox;
  readonly text: string;
  readonly chars: readonly ExtractedPdfChar[];
  readonly non_space_count: number;
  readonly avg_size: number;
  readonly bold_ratio: number;
  readonly italic_ratio: number;
  readonly math_ratio: number;
  readonly dom_color: string;
  /** False when the line's writing direction is not horizontal (rotated watermarks/headers). */
  readonly horizontal?: boolean;
}

export interface ExtractedPdfPage {
  readonly page_index: number;
  readonly bounds: TranslatedPageBox;
  readonly width: number;
  readonly height: number;
  readonly total_non_space_chars: number;
  readonly lines: readonly ExtractedPdfLine[];
  readonly rules: readonly TranslatedPageBox[];
  readonly images: readonly TranslatedPageBox[];
}

export interface RedactionPageReport {
  readonly page_index: number;
  readonly status: TranslatedPageStatus;
  readonly reason: string | null;
  readonly pre_total: number;
  readonly pre_outside: number;
  readonly post_outside: number;
  readonly residue: number;
  readonly lost: number;
}

export interface MarkerInkProbe {
  readonly group_index: number;
  readonly item_index: number;
  /** PDF quad bounding box of the single-symbol bullet marker [x0, y0, x1, y1]. */
  readonly box: TranslatedPageBox;
  /** Vertical span [y0, y1] of the first line's body glyphs (excluding the marker). */
  readonly body_y: readonly [number, number];
  /** Upper x bound (midpoint before the first body glyph) so clip padding never enters body text. */
  readonly max_x: number;
}

export interface MeasuredMarkerInk {
  readonly group_index: number;
  readonly item_index: number;
  readonly ink: TranslatedPageMarkerInk | null;
}

type RawCharTuple = readonly [
  string, // 0: char
  number, // 1: x0
  number, // 2: y0
  number, // 3: x1
  number, // 4: y1
  number, // 5: ox
  number, // 6: oy
  number, // 7: size
  number, // 8: fontIdx
  number, // 9: flags (1=bold, 2=italic, 4=math, 8=serif)
  string, // 10: color hex
];

interface RawExtractedLine {
  readonly bbox: [number, number, number, number];
  readonly tight: [number, number, number, number];
  readonly text: string;
  readonly chars: RawCharTuple[];
  readonly horizontal: boolean;
}

interface RawExtractedPage {
  readonly page_index: number;
  readonly bounds: [number, number, number, number];
  readonly total_non_space_chars: number;
  readonly fonts: string[];
  readonly lines: RawExtractedLine[];
  readonly rules: [number, number, number, number][];
  readonly images: [number, number, number, number][];
}

interface RawExtractOutput {
  readonly page_count: number;
  readonly pages: RawExtractedPage[];
}

// MuPDF JavaScript executed by `mutool run` to extract per-page character
// geometry, styles, horizontal rules and raster image boxes in one pass.
const EXTRACT_SCRIPT = `
var pdfPath = scriptArgs[0];
var outPath = scriptArgs[1];
var arg2 = scriptArgs[2];
var arg3 = scriptArgs[3];

function round2(v) { return Math.round(v * 100) / 100; }
function toHexByte(v) {
  var n = Math.max(0, Math.min(255, Math.round(v * 255)));
  var h = n.toString(16);
  return h.length < 2 ? "0" + h : h;
}
function colorToHex(color) {
  if (color === 0) return "#000000";
  if (typeof color === "number") {
    var r = ((color >> 16) & 255) / 255;
    var g = ((color >> 8) & 255) / 255;
    var b = (color & 255) / 255;
    return "#" + toHexByte(r) + toHexByte(g) + toHexByte(b);
  }
  if (!color || !color.length) return "#000000";
  if (color.length === 1) {
    var g1 = toHexByte(color[0]);
    return "#" + g1 + g1 + g1;
  }
  if (color.length >= 4) {
    var k = color[3];
    return "#" + toHexByte((1 - color[0]) * (1 - k)) + toHexByte((1 - color[1]) * (1 - k)) + toHexByte((1 - color[2]) * (1 - k));
  }
  return "#" + toHexByte(color[0]) + toHexByte(color[1]) + toHexByte(color[2]);
}
function stripSubsetPrefix(name) {
  return (name || "").replace(/^[A-Z]{6}\\+/, "");
}
function isMathFont(name) {
  return /(?:CMMI|CMSY|CMEX|MSAM|MSBM|EUFM|EUSM|Math|Symbol|MTMI|MTSY|STIXMath|CambriaMath|LMATH|LatinModernMath|TXSY|TXMI|PXSY|PXMI)/i.test(name);
}
var KNOWN_SANS_RE = /(?:Sans|Helvetica|Helv|Arial|Myriad|Roboto|Futura|Frutiger|Calibri|Verdana|Tahoma|Trebuchet|Segoe|Inter|Lato|OpenSans|NotoSans|SourceSans|FiraSans|Gill|Univers|Avenir|Gotham|Proxima|Montserrat|Graphik|Franklin|Optima|CentGothic|CenturyGothic|AvantGarde|Akzidenz|DIN|Eurostile|Syntax|MetaPlus|SFPro|SFUI|CMSS|LMSS|SFSS|NimbusSan|URWGothic|DejaVuSans|LiberationSans|FreeSans|Heiti|SimHei|PingFang|MicrosoftYaHei|Meiryo)/i;
var KNOWN_SERIF_RE = /(?:Serif|Times|Roman|NimbusRom|Garamond|Georgia|Palatino|Cambria|Baskerville|Caslon|Minion|Arno|ScalaPro|Sabon|Bembo|Century|Bookman|Charter|Utopia|NewCentury|Rockwell|Clarendon|STIX|XITS|Libertine|LinuxLibertine|Merriweather|Playfair|Lora|Crimson|PTSerif|NotoSerif|SourceSerif|DejaVuSerif|LiberationSerif|FreeSerif|CMR\\d|CMBX|CMTI|CMSL|LMRoman|SFRM|SFBX|SFTI|Songti|SimSun|MingLiU|HiraginoMincho)/i;
var KNOWN_BOLD_NAME_RE = /(?:^|[+\\-_.])(?:SemiBold|Semibold|Semi|Smbd|SemiBd|DemiBold|Demibold|Demi|Bold|Bd|ExtraBold|ExBd|UltraBold|UltBd|Heavy|Hvy|Hv|Black|Blk|Ultra|Super|BX\\d|SFBX|CMB\\d|LMBX)(?:$|[+\\-_.0-9])/i;
var KNOWN_REGULAR_NAME_RE = /(?:^|[+\\-_.])(?:Regular|Regu|Roman|Book|Light|Lt|Thin|Medium|Medi|Subhead|Normal)(?:$|[+\\-_.0-9])/i;

var KNOWN_MONO_RE = /(?:^|[+\\-_.])(?:Mono|Courier|Consolas|Inconsolata|Menlo|Monaco|SFTT|CMTT|LMTT|NimbusMono|DejaVuSansMono|LiberationMono|FreeMono)(?:$|[+\\-_.0-9])/i;

function isObfuscatedFontName(font, name) {
  if (font && font.isMono && font.isMono()) return false;
  var clean = stripSubsetPrefix(name);
  if (!clean) return false;
  if (isMathFont(clean) || KNOWN_MONO_RE.test(clean) || KNOWN_SANS_RE.test(clean) || KNOWN_SERIF_RE.test(clean)) return false;
  return true;
}

// Measure rendered vertical stem thickness (stemEm) and serif foot flare (flare)
// for obfuscated subset fonts (e.g. TNQ AdvOT* fonts whose PDF /Flags and
// /FontWeight omit weight or misreport the Serif flag). Cached per base font name.
var docGlyphMetrics = {};
function measureGlyph(font, ch, size) {
  var g = font.encodeCharacter(ch.charCodeAt(0));
  if (!g) return null;
  var W = 60, H = 60;
  var pix = new Pixmap(ColorSpace.DeviceGray, [0, 0, W, H], false);
  pix.clear(255);
  var dev = new DrawDevice(Matrix.identity, pix);
  var text = new Text();
  text.showGlyph(font, [size, 0, 0, -size, 8, 46], g, ch.charCodeAt(0), false);
  dev.fillText(text, Matrix.identity, ColorSpace.DeviceGray, [0], 1);
  dev.close();
  var minX = W, minY = H, maxX = -1, maxY = -1, ink = 0;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var v = 255 - pix.getSample(x, y, 0);
      if (v > 25) {
        ink += v / 255;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (ink < 4.5 || maxY <= minY) return null;
  var gh = maxY - minY + 1;
  var runs = [];
  var yMid0 = minY + Math.floor(gh * 0.35);
  var yMid1 = minY + Math.floor(gh * 0.65);
  for (var y2 = yMid0; y2 <= yMid1; y2++) {
    var r = 0;
    for (var x2 = minX; x2 <= maxX + 1; x2++) {
      var a2 = x2 <= maxX ? (255 - pix.getSample(x2, y2, 0)) / 255 : 0;
      if (a2 > 0.15) r += a2;
      else if (r > 0.5) { runs.push(r); r = 0; }
    }
  }
  runs.sort(function (a, b) { return a - b; });
  var medRun = runs.length ? runs[Math.floor(runs.length / 2)] : 0;
  var rowInk = [];
  for (var y3 = minY; y3 <= maxY; y3++) {
    var s = 0;
    for (var x3 = minX; x3 <= maxX; x3++) s += (255 - pix.getSample(x3, y3, 0)) / 255;
    rowInk.push(s);
  }
  var midInk = rowInk.slice(Math.floor(gh * 0.4), Math.floor(gh * 0.7)).sort(function (a, b) { return a - b; });
  var botInk = rowInk.slice(Math.max(0, gh - Math.max(2, Math.ceil(gh * 0.1))));
  var midMed = midInk.length ? midInk[Math.floor(midInk.length / 2)] : 1;
  var botMax = Math.max.apply(null, botInk);
  return { stemEm: medRun / size, flare: botMax / Math.max(1, midMed) };
}
function getObfuscatedMetrics(font, name) {
  if (!font || !name || !isObfuscatedFontName(font, name)) return null;
  var cacheKey = stripSubsetPrefix(name) || name;
  if (Object.prototype.hasOwnProperty.call(docGlyphMetrics, cacheKey)) return docGlyphMetrics[cacheKey];
  // Prioritized representative glyphs that measure both stem weight and serif
  // flare; stop once 4 glyphs render to avoid redundant pixmap scans.
  var sampleChars = ["n", "h", "i", "r", "H", "p", "m", "I", "l", "F", "o", "e", "a", "E"];
  var stems = [], flares = [];
  try {
    for (var i = 0; i < sampleChars.length && stems.length < 4; i++) {
      var m = measureGlyph(font, sampleChars[i], 44);
      if (m) {
        stems.push(m.stemEm);
        flares.push(m.flare);
      }
    }
  } catch (_err) {}
  stems.sort(function (a, b) { return a - b; });
  flares.sort(function (a, b) { return a - b; });
  var res = {
    stemEm: stems.length >= 2 ? stems[Math.floor(stems.length / 2)] : -1,
    flare: flares.length >= 2 ? flares[Math.floor(flares.length / 2)] : -1
  };
  docGlyphMetrics[cacheKey] = res;
  return res;
}

function isBoldFont(font, name, desc) {
  if (font && font.isBold && font.isBold()) return true;
  if (desc && desc.weight >= 600) return true;
  if (desc && desc.flags >= 0 && (desc.flags & 262144) !== 0) return true;
  var clean = stripSubsetPrefix(name);
  if (/\\.(?:B|BI)(?:$|[+\\-_])/i.test(clean)) return true;
  if (/NimbusRom.*Medi/i.test(clean)) return true;
  if (KNOWN_BOLD_NAME_RE.test(clean)) return true;
  if (KNOWN_REGULAR_NAME_RE.test(clean)) return false;
  var metrics = getObfuscatedMetrics(font, name);
  if (metrics && metrics.stemEm > 0) return metrics.stemEm >= 0.128;
  return false;
}
function isItalicFont(font, name, desc) {
  if (font && font.isItalic && font.isItalic()) return true;
  if (desc && desc.flags >= 0 && (desc.flags & 64) !== 0) return true;
  var clean = stripSubsetPrefix(name);
  if (/\\.(?:I|BI)(?:$|[+\\-_])/i.test(clean)) return true;
  return /(?:^|[+\\-_.])(?:Ital|Italic|It|Obliq|Oblique|Slant|TI\\d|SFTI|SL\\d|SFSL)(?:$|[+\\-_.0-9])/i.test(clean);
}
function isSerifFont(font, name, desc) {
  var clean = stripSubsetPrefix(name);
  if (KNOWN_SANS_RE.test(clean)) return false;
  if (KNOWN_SERIF_RE.test(clean)) return true;
  var metrics = getObfuscatedMetrics(font, name);
  if (metrics && metrics.flare > 0) return metrics.flare >= 1.48;
  if (desc && desc.flags >= 0) {
    return (desc.flags & 2) !== 0;
  }
  return font && font.isSerif ? Boolean(font.isSerif()) : true;
}
function collectPageFontDescriptors(page) {
  var map = {};
  try {
    var obj = page.getObject();
    var res = obj ? obj.get("Resources") : null;
    var fonts = res ? res.get("Font") : null;
    if (fonts && fonts.forEach) {
      fonts.forEach(function (v) {
        try {
          var base = v.get("BaseFont");
          var bn = base ? base.asName() : "";
          if (!bn) return;
          var fd = v.get("FontDescriptor");
          if (!fd) {
            var desc = v.get("DescendantFonts");
            if (desc && desc.length > 0) fd = desc.get(0).get("FontDescriptor");
          }
          var flags = fd && fd.get("Flags") ? fd.get("Flags").asNumber() : -1;
          var weight = fd && fd.get("FontWeight") ? fd.get("FontWeight").asNumber() : -1;
          var info = { flags: flags, weight: weight };
          map[bn] = info;
          var stripped = stripSubsetPrefix(bn);
          if (!map[stripped]) map[stripped] = info;
        } catch (_e1) {}
      });
    }
  } catch (_e0) {}
  return map;
}
function transformPoint(ctm, x, y) {
  return [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
}
function rectFromUnitCtm(ctm) {
  var p0 = transformPoint(ctm, 0, 0);
  var p1 = transformPoint(ctm, 1, 0);
  var p2 = transformPoint(ctm, 0, 1);
  var p3 = transformPoint(ctm, 1, 1);
  return [
    round2(Math.min(p0[0], p1[0], p2[0], p3[0])),
    round2(Math.min(p0[1], p1[1], p2[1], p3[1])),
    round2(Math.max(p0[0], p1[0], p2[0], p3[0])),
    round2(Math.max(p0[1], p1[1], p2[1], p3[1]))
  ];
}
function recordRule(rules, path, ctm, stroke) {
  var bb = stroke ? path.getBounds(stroke, ctm) : path.getBounds(null, ctm);
  if (!bb) return;
  var w = bb[2] - bb[0];
  var h = bb[3] - bb[1];
  if (h <= 4.5 && w >= 20) {
    rules.push([round2(bb[0]), round2(bb[1]), round2(bb[2]), round2(bb[3])]);
  }
}

var doc = Document.openDocument(pdfPath);
var totalPages = doc.countPages();
var pageList = [];
if (arg3 === undefined || arg3 === "") {
  var parts = String(arg2 || "").split(",");
  for (var pi = 0; pi < parts.length; pi++) {
    if (!parts[pi]) continue;
    var idx = Number(parts[pi]);
    if (idx >= 0 && idx < totalPages) pageList.push(idx);
  }
} else {
  var startPage = Number(arg2);
  var last = Math.min(totalPages, Number(arg3));
  for (var p0 = startPage; p0 < last; p0++) pageList.push(p0);
}
var pages = [];

for (var li = 0; li < pageList.length; li++) {
  var p = pageList[li];
  var page = doc.loadPage(p);
  var bounds = page.getBounds();
  var W = bounds[2] - bounds[0];
  var H = bounds[3] - bounds[1];

  var fontDescMap = collectPageFontDescriptors(page);
  var fontMap = {};
  var fontFlags = [];
  var fonts = [];
  var lastFont = null;
  var lastFIdx = 0;
  var lastFlags = 8;
  function resolveFont(font) {
    if (font === lastFont && font !== null) return lastFIdx;
    var key = font ? (font.getName() || "") : "";
    var idx;
    if (Object.prototype.hasOwnProperty.call(fontMap, key)) {
      idx = fontMap[key];
    } else {
      idx = fonts.length;
      fonts.push(key);
      fontMap[key] = idx;
      var desc = fontDescMap[key] || fontDescMap[stripSubsetPrefix(key)] || null;
      fontFlags[idx] =
        (isBoldFont(font, key, desc) ? 1 : 0) |
        (isItalicFont(font, key, desc) ? 2 : 0) |
        (isMathFont(key) ? 4 : 0) |
        (isSerifFont(font, key, desc) ? 8 : 0);
    }
    lastFont = font;
    lastFIdx = idx;
    lastFlags = fontFlags[idx];
    return idx;
  }

  var lines = [];
  var curLine = null;
  var totalNonSpace = 0;

  var st = page.toStructuredText("preserve-whitespace,collect-styles");
  st.walk({
    beginLine: function (bbox, wmode, dir) {
      var horizontal = !wmode && (!dir || (Math.abs(dir[0]) > 0.9 && Math.abs(dir[1]) < 0.1));
      curLine = {
        bbox: [round2(bbox[0]), round2(bbox[1]), round2(bbox[2]), round2(bbox[3])],
        text: "",
        chars: [],
        horizontal: horizontal,
        tx0: 1e9, ty0: 1e9, tx1: -1e9, ty1: -1e9
      };
    },
    endLine: function () {
      if (curLine && curLine.chars.length > 0 && curLine.tx0 < curLine.tx1) {
        lines.push({
          bbox: curLine.bbox,
          tight: [round2(curLine.tx0), round2(curLine.ty0), round2(curLine.tx1), round2(curLine.ty1)],
          text: curLine.text,
          chars: curLine.chars,
          horizontal: curLine.horizontal
        });
      }
      curLine = null;
    },
    onChar: function (c, origin, font, size, quad, color) {
      if (!curLine) return;
      curLine.text += c;
      var x0 = Math.min(quad[0], quad[2], quad[4], quad[6]);
      var y0 = Math.min(quad[1], quad[3], quad[5], quad[7]);
      var x1 = Math.max(quad[0], quad[2], quad[4], quad[6]);
      var y1 = Math.max(quad[1], quad[3], quad[5], quad[7]);
      var fIdx = resolveFont(font);
      var flags = lastFlags;
      var hex = colorToHex(color);
      var trimmed = c.trim();
      if (trimmed.length > 0) {
        totalNonSpace++;
        if (x0 < curLine.tx0) curLine.tx0 = x0;
        if (y0 < curLine.ty0) curLine.ty0 = y0;
        if (x1 > curLine.tx1) curLine.tx1 = x1;
        if (y1 > curLine.ty1) curLine.ty1 = y1;
      }
      curLine.chars.push([
        c,
        round2(x0), round2(y0), round2(x1), round2(y1),
        round2(origin[0]), round2(origin[1]),
        round2(size),
        fIdx,
        flags,
        hex
      ]);
    }
  });

  var rules = [];
  var images = [];
  try {
    page.run({
      fillPath: function (path, evenOdd, ctm) {
        recordRule(rules, path, ctm, null);
      },
      strokePath: function (path, stroke, ctm) {
        recordRule(rules, path, ctm, stroke);
      },
      fillImage: function (_image, ctm) {
        var r = rectFromUnitCtm(ctm);
        var rw = r[2] - r[0], rh = r[3] - r[1];
        if (rw >= 8 && rh >= 8 && !(rw > W * 0.92 && rh > H * 0.92)) {
          images.push(r);
        }
      },
      fillImageMask: function (_image, ctm) {
        var r = rectFromUnitCtm(ctm);
        var rw = r[2] - r[0], rh = r[3] - r[1];
        if (rw >= 8 && rh >= 8 && !(rw > W * 0.92 && rh > H * 0.92)) {
          images.push(r);
        }
      }
    }, Matrix.identity);
  } catch (_err) {
    // Ignore optional non-text device extraction issues; text extraction stays intact.
  }

  pages.push({
    page_index: p,
    bounds: [round2(bounds[0]), round2(bounds[1]), round2(bounds[2]), round2(bounds[3])],
    total_non_space_chars: totalNonSpace,
    fonts: fonts,
    lines: lines,
    rules: rules,
    images: images
  });
}

var buf = new Buffer();
buf.write(JSON.stringify({ page_count: totalPages, pages: pages }));
buf.save(outPath);
`;

// Shared ES5 helper for MuPDF JS (`mutool run`) to render only the tiny clip
// region of each single-symbol bullet marker at 8x on the original PDF page
// and compute its ink bounding box in pt.
const MEASURE_MARKER_INK_HELPER = `
function round2Ink(v) { return Math.round(v * 100) / 100; }

function estimateBorderBg(pix, w, h) {
  var counts = {};
  var sumR = {};
  var sumG = {};
  var sumB = {};
  function sample(x, y) {
    var r = pix.getSample(x, y, 0);
    var g = pix.getSample(x, y, 1);
    var b = pix.getSample(x, y, 2);
    var key = (r >> 3) + "," + (g >> 3) + "," + (b >> 3);
    counts[key] = (counts[key] || 0) + 1;
    sumR[key] = (sumR[key] || 0) + r;
    sumG[key] = (sumG[key] || 0) + g;
    sumB[key] = (sumB[key] || 0) + b;
  }
  var x, y;
  for (x = 0; x < w; x++) {
    sample(x, 0);
    if (h > 1) sample(x, h - 1);
  }
  for (y = 1; y < h - 1; y++) {
    sample(0, y);
    if (w > 1) sample(w - 1, y);
  }
  var bestKey = null;
  var bestCount = -1;
  for (var k in counts) {
    if (counts[k] > bestCount) {
      bestCount = counts[k];
      bestKey = k;
    }
  }
  if (!bestKey || bestCount <= 0) return [255, 255, 255];
  return [
    Math.round(sumR[bestKey] / bestCount),
    Math.round(sumG[bestKey] / bestCount),
    Math.round(sumB[bestKey] / bestCount)
  ];
}

function measurePageMarkerInks(page, probes) {
  if (!probes || !probes.length) return [];
  var bounds = page.getBounds();
  var dl = page.toDisplayList();
  var scale = 8;
  var pad = 0.5;
  var threshold = 36;
  var results = [];

  for (var i = 0; i < probes.length; i++) {
    var pr = probes[i];
    var box = pr.box;
    var clipX0 = Math.max(bounds[0], box[0] - pad);
    var clipX1 = Math.min(bounds[2], pr.max_x, box[2] + pad);
    var clipY0 = Math.max(bounds[1], box[1] - pad);
    var clipY1 = Math.min(bounds[3], box[3] + pad);
    var rx0 = Math.floor(clipX0 * scale);
    var ry0 = Math.floor(clipY0 * scale);
    var rx1 = Math.ceil(clipX1 * scale);
    var ry1 = Math.ceil(clipY1 * scale);
    if (rx1 <= rx0 || ry1 <= ry0) {
      results.push({ group_index: pr.group_index, item_index: pr.item_index, ink: null });
      continue;
    }
    var pix = new Pixmap(ColorSpace.DeviceRGB, [rx0, ry0, rx1, ry1], false);
    pix.clear(255);
    var dev = new DrawDevice(Matrix.identity, pix);
    dl.run(dev, [scale, 0, 0, scale, 0, 0], [rx0, ry0, rx1, ry1]);
    dev.close();

    var w = pix.getWidth();
    var h = pix.getHeight();
    var bg = estimateBorderBg(pix, w, h);
    var bgR = bg[0], bgG = bg[1], bgB = bg[2];

    var rowMinX = [];
    var rowMaxX = [];
    var rowCnt = [];
    var y, x;
    for (y = 0; y < h; y++) {
      var rMin = w, rMax = -1, cnt = 0;
      for (x = 0; x < w; x++) {
        var dr = Math.abs(pix.getSample(x, y, 0) - bgR);
        var dg = Math.abs(pix.getSample(x, y, 1) - bgG);
        var db = Math.abs(pix.getSample(x, y, 2) - bgB);
        if (dr > threshold || dg > threshold || db > threshold) {
          if (x < rMin) rMin = x;
          if (x > rMax) rMax = x;
          cnt++;
        }
      }
      rowMinX.push(rMin);
      rowMaxX.push(rMax);
      rowCnt.push(cnt);
    }

    var bands = [];
    var cur = null;
    for (y = 0; y < h; y++) {
      if (rowCnt[y] > 0) {
        if (!cur) {
          cur = { y0: y, y1: y };
        } else if (y - cur.y1 <= scale) {
          cur.y1 = y;
        } else {
          bands.push(cur);
          cur = { y0: y, y1: y };
        }
      }
    }
    if (cur) bands.push(cur);

    var ink = null;
    if (bands.length > 0) {
      var chosen = bands[0];
      if (bands.length > 1) {
        var complete = [];
        for (var bi = 0; bi < bands.length; bi++) {
          if (bands[bi].y0 > 0 && bands[bi].y1 < h - 1) complete.push(bands[bi]);
        }
        var pool = complete.length > 0 ? complete : bands;
        var bodyY0Px = pr.body_y[0] * scale - ry0;
        var bodyY1Px = pr.body_y[1] * scale - ry0;
        var bodyMidPx = (bodyY0Px + bodyY1Px) / 2;
        chosen = pool[0];
        var bestScore = Infinity;
        for (var pi = 0; pi < pool.length; pi++) {
          var b = pool[pi];
          var bMid = (b.y0 + b.y1) / 2;
          var overlap = Math.max(0, Math.min(b.y1, bodyY1Px) - Math.max(b.y0, bodyY0Px));
          var dist = Math.abs(bMid - bodyMidPx) - (overlap > 0 ? 1000 : 0);
          if (dist < bestScore) {
            bestScore = dist;
            chosen = b;
          }
        }
      }
      var minX = w, maxX = -1;
      for (y = chosen.y0; y <= chosen.y1; y++) {
        if (rowCnt[y] > 0) {
          if (rowMinX[y] < minX) minX = rowMinX[y];
          if (rowMaxX[y] > maxX) maxX = rowMaxX[y];
        }
      }
      if (maxX >= minX) {
        ink = {
          width: round2Ink((maxX - minX + 1) / scale),
          height: round2Ink((chosen.y1 - chosen.y0 + 1) / scale)
        };
      }
    }

    if (dev.destroy) dev.destroy();
    if (pix.destroy) pix.destroy();
    results.push({ group_index: pr.group_index, item_index: pr.item_index, ink: ink });
  }

  if (dl.destroy) dl.destroy();
  return results;
}
`;

// MuPDF JavaScript executed by `mutool run` to verify every page's text-only
// redactions and then emit a clean PDF where only verified pages are redacted.
const REDACT_SCRIPT = `
var pdfPath = scriptArgs[0];
var planPath = scriptArgs[1];
var outPdfPath = scriptArgs[2];
var reportPath = scriptArgs[3];

var plan = JSON.parse(read(planPath));
var rectsByPage = plan.pages || {};
var markerProbesByPage = plan.marker_probes || {};
${MEASURE_MARKER_INK_HELPER}

function countChars(page, rects) {
  var st = page.toStructuredText("preserve-whitespace");
  var total = 0;
  var inside = 0;
  st.walk({
    onChar: function (c, _origin, _font, _size, quad) {
      if (!c.trim()) return;
      total++;
      if (!rects || !rects.length) return;
      var cx = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      var cy = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3]) {
          inside++;
          break;
        }
      }
    }
  });
  return { total: total, inside: inside };
}

function applyPageRedactions(page, rects) {
  for (var i = 0; i < rects.length; i++) {
    var annot = page.createAnnotation("Redact");
    annot.setRect(rects[i]);
    annot.update();
  }
  // black_boxes=false, image_method=0 (NONE), line_art=0 (NONE), text=0 (REMOVE)
  page.applyRedactions(false, 0, 0, 0);
}

var verifyDoc = Document.openDocument(pdfPath);
var totalPages = verifyDoc.countPages();
var reports = [];
var verifiedPages = {};
var markerInksByPage = {};

for (var p = 0; p < totalPages; p++) {
  var page = verifyDoc.loadPage(p);
  var rects = rectsByPage[String(p)] || [];
  var pageProbes = markerProbesByPage[String(p)] || [];
  if (pageProbes.length) {
    markerInksByPage[String(p)] = measurePageMarkerInks(page, pageProbes);
  }
  var before = countChars(page, rects);
  if (before.total === 0) {
    reports.push({
      page_index: p,
      status: "no-text-layer",
      reason: "no-text-layer",
      pre_total: 0,
      pre_outside: 0,
      post_outside: 0,
      residue: 0,
      lost: 0
    });
    continue;
  }
  if (!rects.length) {
    reports.push({
      page_index: p,
      status: "ok",
      reason: null,
      pre_total: before.total,
      pre_outside: before.total,
      post_outside: before.total,
      residue: 0,
      lost: 0
    });
    continue;
  }

  applyPageRedactions(page, rects);
  var after = countChars(page, rects);
  var preOutside = before.total - before.inside;
  var postOutside = after.total - after.inside;
  var residue = after.inside;
  var lost = Math.max(0, preOutside - postOutside);
  var extra = Math.max(0, postOutside - preOutside);

  if (residue === 0 && postOutside === preOutside) {
    verifiedPages[String(p)] = true;
    reports.push({
      page_index: p,
      status: "ok",
      reason: null,
      pre_total: before.total,
      pre_outside: preOutside,
      post_outside: postOutside,
      residue: 0,
      lost: 0
    });
  } else {
    var reason = "residue=" + residue + ", lost=" + lost + (extra > 0 ? ", extra=" + extra : "");
    reports.push({
      page_index: p,
      status: "verify-failed",
      reason: reason,
      pre_total: before.total,
      pre_outside: preOutside,
      post_outside: postOutside,
      residue: residue,
      lost: lost
    });
  }
}

// Re-open original PDF so any verify-failed or no-text-layer page stays untouched.
var outDoc = Document.openDocument(pdfPath);
for (var p2 = 0; p2 < totalPages; p2++) {
  if (!verifiedPages[String(p2)]) continue;
  var outRects = rectsByPage[String(p2)] || [];
  if (!outRects.length) continue;
  applyPageRedactions(outDoc.loadPage(p2), outRects);
}
outDoc.save(outPdfPath, "compress,garbage");

var buf = new Buffer();
buf.write(JSON.stringify({ page_count: totalPages, reports: reports, marker_inks: markerInksByPage }));
buf.save(reportPath);
`;

// MuPDF JavaScript executed by `mutool run` to verify redactions for a window
// of pages and emit one standalone single-page clean PDF per page (`page-<n>.pdf`).
const REDACT_PAGES_SCRIPT = `
var pdfPath = scriptArgs[0];
var planPath = scriptArgs[1];
var outDir = scriptArgs[2];
var reportPath = scriptArgs[3];

var plan = JSON.parse(read(planPath));
var rectsByPage = plan.pages || {};
var markerProbesByPage = plan.marker_probes || {};
var pageIndices = plan.page_indices || [];
${MEASURE_MARKER_INK_HELPER}

function countChars(page, rects) {
  var st = page.toStructuredText("preserve-whitespace");
  var total = 0;
  var inside = 0;
  st.walk({
    onChar: function (c, _origin, _font, _size, quad) {
      if (!c.trim()) return;
      total++;
      if (!rects || !rects.length) return;
      var cx = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      var cy = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3]) {
          inside++;
          break;
        }
      }
    }
  });
  return { total: total, inside: inside };
}

function applyPageRedactions(page, rects) {
  for (var i = 0; i < rects.length; i++) {
    var annot = page.createAnnotation("Redact");
    annot.setRect(rects[i]);
    annot.update();
  }
  // black_boxes=false, image_method=0 (NONE), line_art=0 (NONE), text=0 (REMOVE)
  page.applyRedactions(false, 0, 0, 0);
}

var srcDoc = Document.openDocument(pdfPath);
var srcPdf = srcDoc.asPDF();
var totalPages = srcDoc.countPages();
var reports = [];
var markerInksByPage = {};

for (var idx = 0; idx < pageIndices.length; idx++) {
  var p = pageIndices[idx];
  if (p < 0 || p >= totalPages) continue;
  var rects = rectsByPage[String(p)] || [];
  var outPath = outDir + "/page-" + (p + 1) + ".pdf";

  var dst = new PDFDocument();
  dst.graftPage(-1, srcPdf, p);
  var page = dst.loadPage(0);
  var pageProbes = markerProbesByPage[String(p)] || [];
  if (pageProbes.length) {
    markerInksByPage[String(p)] = measurePageMarkerInks(page, pageProbes);
  }
  var before = countChars(page, rects);

  if (before.total === 0) {
    dst.save(outPath, "compress");
    reports.push({
      page_index: p,
      status: "no-text-layer",
      reason: "no-text-layer",
      pre_total: 0,
      pre_outside: 0,
      post_outside: 0,
      residue: 0,
      lost: 0
    });
    continue;
  }

  if (!rects.length) {
    dst.save(outPath, "compress");
    reports.push({
      page_index: p,
      status: "ok",
      reason: null,
      pre_total: before.total,
      pre_outside: before.total,
      post_outside: before.total,
      residue: 0,
      lost: 0
    });
    continue;
  }

  applyPageRedactions(page, rects);
  var after = countChars(page, rects);
  var preOutside = before.total - before.inside;
  var postOutside = after.total - after.inside;
  var residue = after.inside;
  var lost = Math.max(0, preOutside - postOutside);
  var extra = Math.max(0, postOutside - preOutside);

  if (residue === 0 && postOutside === preOutside) {
    dst.save(outPath, "compress");
    reports.push({
      page_index: p,
      status: "ok",
      reason: null,
      pre_total: before.total,
      pre_outside: preOutside,
      post_outside: postOutside,
      residue: 0,
      lost: 0
    });
  } else {
    var fallback = new PDFDocument();
    fallback.graftPage(-1, srcPdf, p);
    fallback.save(outPath, "compress");
    var reason = "residue=" + residue + ", lost=" + lost + (extra > 0 ? ", extra=" + extra : "");
    reports.push({
      page_index: p,
      status: "verify-failed",
      reason: reason,
      pre_total: before.total,
      pre_outside: preOutside,
      post_outside: postOutside,
      residue: residue,
      lost: lost
    });
  }
}

var buf = new Buffer();
buf.write(JSON.stringify({ page_count: totalPages, reports: reports, marker_inks: markerInksByPage }));
buf.save(reportPath);
`;

function runMutool(
  runtime: MupdfRuntime,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      runtime.executable,
      args,
      {
        encoding: "utf8",
        timeout: MUPDF_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const detail = stderr?.trim();
        reject(
          new Error(
            detail
              ? `mupdf failed: ${detail.slice(0, 240)}`
              : `mupdf failed: ${error.message}`,
            { cause: error },
          ),
        );
      },
    );
  });
}

function hydratePage(raw: RawExtractedPage): ExtractedPdfPage {
  const [bx0, by0, bx1, by1] = raw.bounds;
  const lines: ExtractedPdfLine[] = raw.lines.map((rl) => {
    let nonSpace = 0;
    let sizeSum = 0;
    let boldCount = 0;
    let italicCount = 0;
    let mathCount = 0;
    const colorCounts = new Map<string, number>();

    const chars: ExtractedPdfChar[] = rl.chars.map((t) => {
      const c = t[0];
      const bold = (t[9] & 1) !== 0;
      const italic = (t[9] & 2) !== 0;
      const math = (t[9] & 4) !== 0;
      const serif = (t[9] & 8) !== 0;
      const color = t[10];
      if (c.trim().length > 0) {
        nonSpace++;
        sizeSum += t[7];
        if (bold) boldCount++;
        if (italic) italicCount++;
        if (math) mathCount++;
        colorCounts.set(color, (colorCounts.get(color) ?? 0) + 1);
      }
      return {
        c,
        box: [t[1], t[2], t[3], t[4]],
        ox: t[5],
        oy: t[6],
        size: t[7],
        font: raw.fonts[t[8]] ?? "",
        bold,
        italic,
        serif,
        color,
        math,
      };
    });

    let domColor = "#000000";
    let maxColor = -1;
    for (const [hex, count] of colorCounts) {
      if (count > maxColor) {
        maxColor = count;
        domColor = hex;
      }
    }
    const denom = nonSpace || 1;
    return {
      bbox: rl.bbox,
      tight: rl.tight,
      text: rl.text,
      chars,
      non_space_count: nonSpace,
      avg_size: Math.round((sizeSum / denom) * 100) / 100,
      bold_ratio: boldCount / denom,
      italic_ratio: italicCount / denom,
      math_ratio: mathCount / denom,
      dom_color: domColor,
      horizontal: rl.horizontal !== false,
    };
  });

  return {
    page_index: raw.page_index,
    bounds: raw.bounds,
    width: Math.round((bx1 - bx0) * 100) / 100,
    height: Math.round((by1 - by0) * 100) / 100,
    total_non_space_chars: raw.total_non_space_chars,
    lines,
    rules: raw.rules,
    images: raw.images,
  };
}

/**
 * Extract structured text geometry, styles, rules and images for all pages or
 * a requested window of 0-based `pageIndices` using bundled MuPDF.
 */
export async function extractPdfGeometry(
  pdfPath: string,
  runtime: MupdfRuntime,
  signal?: AbortSignal,
  pageIndices?: readonly number[],
): Promise<{
  readonly page_count: number;
  readonly pages: readonly ExtractedPdfPage[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-ext-"));
  try {
    const scriptPath = join(dir, "extract.js");
    await writeFile(scriptPath, EXTRACT_SCRIPT, "utf8");

    if (pageIndices && pageIndices.length > 0) {
      signal?.throwIfAborted();
      const outPath = join(dir, "window.json");
      await runMutool(
        runtime,
        ["run", scriptPath, pdfPath, outPath, pageIndices.join(",")],
        signal,
      );
      const parsed = JSON.parse(
        await readFile(outPath, "utf8"),
      ) as RawExtractOutput;
      return {
        page_count: parsed.page_count,
        pages: parsed.pages.map(hydratePage),
      };
    }

    const allPages: ExtractedPdfPage[] = [];
    let totalPages = 0;
    let start = 0;

    while (true) {
      signal?.throwIfAborted();
      const end = start + EXTRACT_BATCH_SIZE;
      const outPath = join(dir, `batch-${start}.json`);
      await runMutool(
        runtime,
        ["run", scriptPath, pdfPath, outPath, String(start), String(end)],
        signal,
      );
      const parsed = JSON.parse(
        await readFile(outPath, "utf8"),
      ) as RawExtractOutput;
      totalPages = parsed.page_count;
      for (const page of parsed.pages) allPages.push(hydratePage(page));
      start = end;
      if (start >= totalPages) break;
    }

    return { page_count: totalPages, pages: allPages };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Verify per-page text-only redactions for a window of 0-based `pageIndices`
 * and emit one standalone single-page clean PDF (`page-<n>.pdf`) per page in
 * one `mutool run` invocation.
 */
export async function redactAndVerifyPages(
  pdfPath: string,
  outDir: string,
  rectsByPage: ReadonlyMap<number, readonly TranslatedPageBox[]>,
  pageIndices: readonly number[],
  runtime: MupdfRuntime,
  signal?: AbortSignal,
  markerProbesByPage?: ReadonlyMap<number, readonly MarkerInkProbe[]>,
): Promise<{
  readonly page_count: number;
  readonly reports: readonly RedactionPageReport[];
  readonly marker_inks: Readonly<Record<string, readonly MeasuredMarkerInk[]>>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-redp-"));
  try {
    const scriptPath = join(dir, "redact-pages.js");
    const planPath = join(dir, "plan.json");
    const reportPath = join(dir, "report.json");
    const pagesObj: Record<string, readonly TranslatedPageBox[]> = {};
    for (const [pageIndex, rects] of rectsByPage) {
      pagesObj[String(pageIndex)] = rects;
    }
    const probesObj: Record<string, readonly MarkerInkProbe[]> = {};
    if (markerProbesByPage) {
      for (const [pageIndex, probes] of markerProbesByPage) {
        if (probes.length) probesObj[String(pageIndex)] = probes;
      }
    }
    await Promise.all([
      writeFile(scriptPath, REDACT_PAGES_SCRIPT, "utf8"),
      writeFile(
        planPath,
        JSON.stringify({
          page_indices: pageIndices,
          pages: pagesObj,
          marker_probes: probesObj,
        }),
        "utf8",
      ),
    ]);
    await runMutool(
      runtime,
      ["run", scriptPath, pdfPath, planPath, outDir, reportPath],
      signal,
    );
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      page_count: number;
      reports: RedactionPageReport[];
      marker_inks?: Record<string, MeasuredMarkerInk[]>;
    };
    return {
      page_count: report.page_count,
      reports: report.reports,
      marker_inks: report.marker_inks ?? {},
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Verify per-page text-only redactions and emit a clean PDF in one `mutool run`
 * invocation. Pages failing verification remain unmodified in `outPdfPath`.
 */
export async function redactAndVerifyPdf(
  pdfPath: string,
  outPdfPath: string,
  rectsByPage: ReadonlyMap<number, readonly TranslatedPageBox[]>,
  runtime: MupdfRuntime,
  signal?: AbortSignal,
  markerProbesByPage?: ReadonlyMap<number, readonly MarkerInkProbe[]>,
): Promise<{
  readonly page_count: number;
  readonly reports: readonly RedactionPageReport[];
  readonly marker_inks: Readonly<Record<string, readonly MeasuredMarkerInk[]>>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-tpage-red-"));
  try {
    const scriptPath = join(dir, "redact.js");
    const planPath = join(dir, "plan.json");
    const reportPath = join(dir, "report.json");
    const pagesObj: Record<string, readonly TranslatedPageBox[]> = {};
    for (const [pageIndex, rects] of rectsByPage) {
      pagesObj[String(pageIndex)] = rects;
    }
    const probesObj: Record<string, readonly MarkerInkProbe[]> = {};
    if (markerProbesByPage) {
      for (const [pageIndex, probes] of markerProbesByPage) {
        if (probes.length) probesObj[String(pageIndex)] = probes;
      }
    }
    await Promise.all([
      writeFile(scriptPath, REDACT_SCRIPT, "utf8"),
      writeFile(
        planPath,
        JSON.stringify({ pages: pagesObj, marker_probes: probesObj }),
        "utf8",
      ),
    ]);
    await runMutool(
      runtime,
      ["run", scriptPath, pdfPath, planPath, outPdfPath, reportPath],
      signal,
    );
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      page_count: number;
      reports: RedactionPageReport[];
      marker_inks?: Record<string, MeasuredMarkerInk[]>;
    };
    return {
      page_count: report.page_count,
      reports: report.reports,
      marker_inks: report.marker_inks ?? {},
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
