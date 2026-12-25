/**
 * MuPDF JavaScript (ES5) for the extraction run: the device callbacks that
 * collect a page's images where they show. A figure is often the clipped part
 * of a larger image, whose whole would reach over the columns beside it. Uses
 * `round2` and `rectFromUnitCtm` of the script it is put into.
 */
export const VISIBLE_IMAGES_SCRIPT = `
function visibleImages(bounds, images) {
  var W = bounds[2] - bounds[0], H = bounds[3] - bounds[1];
  var clips = [bounds];
  function clipTo(r) {
    var c = clips[clips.length - 1];
    clips.push([Math.max(c[0], r[0]), Math.max(c[1], r[1]), Math.min(c[2], r[2]), Math.min(c[3], r[3])]);
  }
  // Text and masks narrow nothing here, but each ends with a popClip too.
  function clipAsBefore() { clipTo(bounds); }
  function record(_image, ctm) {
    clipTo(rectFromUnitCtm(ctm));
    var r = clips.pop();
    var rw = r[2] - r[0], rh = r[3] - r[1];
    if (rw >= 8 && rh >= 8 && !(rw > W * 0.92 && rh > H * 0.92)) {
      images.push([round2(r[0]), round2(r[1]), round2(r[2]), round2(r[3])]);
    }
  }
  return {
    clipPath: function (path, evenOdd, ctm) { clipTo(path.getBounds(null, ctm)); },
    clipStrokePath: function (path, stroke, ctm) { clipTo(path.getBounds(stroke, ctm)); },
    clipImageMask: function (_image, ctm) { clipTo(rectFromUnitCtm(ctm)); },
    clipText: clipAsBefore,
    clipStrokeText: clipAsBefore,
    beginMask: clipAsBefore,
    popClip: function () { if (clips.length > 1) clips.pop(); },
    fillImage: record,
    fillImageMask: record
  };
}
`;
