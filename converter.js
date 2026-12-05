// Classic script, not an ES module, so index.html also works when opened
// straight from disk (file://), where browsers block module imports of local
// files. It exposes its API as globalThis.TwoSheeter. From Deno or tests:
//   await import('./converter.js'); const { inspectFile } = globalThis.TwoSheeter;
// pdf-lib and pdf.js are fetched from the CDN on first use via import().
(() => {
'use strict';

const PDF_LIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.esm.js';
let pdfLib = null;
let pdfLibPromise = null;

function pdfLibModule() {
  pdfLibPromise ??= import(PDF_LIB_URL).then(
    (lib) => (pdfLib = lib),
    (error) => {
      pdfLibPromise = null;
      throw new Error(`Couldn't load the PDF library from the internet (${error?.message || error}). Check your connection and try again.`);
    },
  );
  return pdfLibPromise;
}

// Only called after pdfLibModule() has resolved.
const degrees = (angle) => pdfLib.degrees(angle);

const POINTS_PER_INCH = 72;
const SLOT_WIDTH = 5.5 * POINTS_PER_INCH;
const SLOT_HEIGHT = 8.5 * POINTS_PER_INCH;
const SHEET_WIDTH = 11 * POINTS_PER_INCH;
const SHEET_HEIGHT = 8.5 * POINTS_PER_INCH;

const PDFJS_VERSION = '4.10.38';
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
const RASTER_DPI = 300;

function fileType(bytes) {
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 &&
    bytes[3] === 0x46 && bytes[4] === 0x2d
  ) {
    return 'pdf';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
    bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a &&
    bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpg';
  }
  return null;
}

function normalizeBox(box) {
  return {
    left: Math.min(box.x, box.x + box.width),
    bottom: Math.min(box.y, box.y + box.height),
    right: Math.max(box.x, box.x + box.width),
    top: Math.max(box.y, box.y + box.height),
  };
}

function pageGeometry(page) {
  // Visible area is the CropBox clipped to the MediaBox (as viewers do).
  // If they don't overlap, fall back to the MediaBox.
  const media = normalizeBox(page.getMediaBox());
  const crop = normalizeBox(page.getCropBox());
  let left = Math.max(crop.left, media.left);
  let bottom = Math.max(crop.bottom, media.bottom);
  let right = Math.min(crop.right, media.right);
  let top = Math.min(crop.top, media.top);
  if (right <= left || top <= bottom) ({ left, bottom, right, top } = media);

  const width = right - left;
  const height = top - bottom;
  // /Rotate must be a multiple of 90; treat anything else as 0, like pdf.js.
  const angle = page.getRotation().angle;
  const rotation = angle % 90 === 0 ? ((angle % 360) + 360) % 360 : 0;
  const sideways = rotation === 90 || rotation === 270;

  return {
    left,
    bottom,
    right,
    top,
    rotation,
    shownWidth: sideways ? height : width,
    shownHeight: sideways ? width : height,
  };
}

function pagePlacement(shownWidth, shownHeight, rotation, slotX) {
  const scale = Math.min(SLOT_WIDTH / shownWidth, SLOT_HEIGHT / shownHeight);
  const drawnWidth = shownWidth * scale;
  const drawnHeight = shownHeight * scale;
  const left = slotX + (SLOT_WIDTH - drawnWidth) / 2;
  const bottom = (SLOT_HEIGHT - drawnHeight) / 2;

  let x = left;
  let y = bottom;

  if (rotation === 90) {
    y = bottom + drawnHeight;
  } else if (rotation === 180) {
    x = left + drawnWidth;
    y = bottom + drawnHeight;
  } else if (rotation === 270) {
    x = left + drawnWidth;
  }

  return { x, y, scale };
}

function imagePlacement(width, height, orientation, slotX) {
  const swapAxes = orientation >= 5;
  const shownWidth = swapAxes ? height : width;
  const shownHeight = swapAxes ? width : height;
  const scale = Math.min(SLOT_WIDTH / shownWidth, SLOT_HEIGHT / shownHeight);
  const drawnWidth = shownWidth * scale;
  const drawnHeight = shownHeight * scale;
  const left = slotX + (SLOT_WIDTH - drawnWidth) / 2;
  const bottom = (SLOT_HEIGHT - drawnHeight) / 2;

  const drawWidth = width * scale;
  const drawHeight = height * scale;

  let x = left;
  let y = bottom;
  let mirroredWidth = drawWidth;
  let mirroredHeight = drawHeight;
  let rotation = 0;

  switch (orientation) {
    case 2:
      x = left + drawnWidth;
      mirroredWidth = -drawWidth;
      break;
    case 3:
      x = left + drawnWidth;
      y = bottom + drawnHeight;
      rotation = 180;
      break;
    case 4:
      y = bottom + drawnHeight;
      mirroredHeight = -drawHeight;
      break;
    case 5:
      x = left + drawnWidth;
      y = bottom + drawnHeight;
      mirroredHeight = -drawHeight;
      rotation = -90;
      break;
    case 6:
      y = bottom + drawnHeight;
      rotation = -90;
      break;
    case 7:
      mirroredWidth = -drawWidth;
      rotation = -90;
      break;
    case 8:
      x = left + drawnWidth;
      rotation = 90;
      break;
  }

  return { x, y, width: mirroredWidth, height: mirroredHeight, rotate: degrees(rotation) };
}

function exifOrientation(bytes, tiff) {
  if (tiff + 8 > bytes.length) return 1;

  const littleEndian =
    bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49 &&
    bytes[tiff + 2] === 0x2a && bytes[tiff + 3] === 0x00;
  const bigEndian =
    bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d &&
    bytes[tiff + 2] === 0x00 && bytes[tiff + 3] === 0x2a;

  if (!littleEndian && !bigEndian) return 1;

  const u16 = (at) =>
    littleEndian ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
  const u32 = (at) =>
    littleEndian
      ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
      : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > bytes.length) return 1;

  const count = u16(ifd);
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > bytes.length) break;

    if (u16(entry) === 0x0112 && u16(entry + 2) === 3) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }

  return 1;
}

function jpegInfo(bytes) {
  const info = { width: 0, height: 0, orientation: 1 };
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return info;

  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }

    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }

    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;

    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) break;

    const segment = offset + 4;
    const end = offset + 2 + length;
    if (end > bytes.length) break;

    const isExif =
      marker === 0xe1 &&
      segment + 6 <= end &&
      bytes[segment] === 0x45 && bytes[segment + 1] === 0x78 &&
      bytes[segment + 2] === 0x69 && bytes[segment + 3] === 0x66 &&
      bytes[segment + 4] === 0x00 && bytes[segment + 5] === 0x00;

    if (isExif) {
      info.orientation = exifOrientation(bytes, segment + 6);
    } else if (
      marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc &&
      segment + 5 <= end
    ) {
      info.height = (bytes[segment + 1] << 8) | bytes[segment + 2];
      info.width = (bytes[segment + 3] << 8) | bytes[segment + 4];
    }

    offset = end;
  }

  return info;
}

function pngSize(bytes) {
  if (bytes.length < 24) return { width: 0, height: 0 };
  const u32 = (at) =>
    ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  return { width: u32(16), height: u32(20) };
}

let pdfjsPromise = null;

function loadPdfJs() {
  pdfjsPromise ??= import(PDFJS_URL).then(
    (pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      return pdfjs;
    },
    (error) => {
      pdfjsPromise = null;
      throw error;
    },
  );
  return pdfjsPromise;
}

async function openWithPdfJs(bytes) {
  const pdfjs = await loadPdfJs();
  try {
    // pdf.js transfers the buffer to its worker, so hand it a copy.
    return await pdfjs.getDocument({ data: bytes.slice() }).promise;
  } catch (error) {
    if (error?.name === 'PasswordException') {
      throw new Error('That PDF needs a password to open. Remove the password and try again.');
    }
    throw error;
  }
}

function hasEncryptEntry(bytes) {
  const needle = [0x2f, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74]; // "/Encrypt"
  outer: for (let i = 0; i <= bytes.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

// Returns a pdf-lib document, or null when the PDF is encrypted. pdf-lib
// can't decrypt content, but many flyers are "encrypted" only to restrict
// editing/copying and open without a password — pdf.js handles those.
async function loadWithPdfLib(bytes) {
  const { PDFDocument } = await pdfLibModule();
  try {
    return await PDFDocument.load(bytes);
  } catch (error) {
    if (/encrypt/i.test(error?.message || '') || hasEncryptEntry(bytes)) return null;
    throw error;
  }
}

async function renderPdfPage(doc, pageNumber) {
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const fit = Math.min(SLOT_WIDTH / base.width, SLOT_HEIGHT / base.height);
  const viewport = page.getViewport({ scale: (RASTER_DPI / POINTS_PER_INCH) * fit });

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);

  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot rasterize PDFs.');

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport, intent: 'print' }).promise;

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('Could not rasterize that PDF.'))),
      'image/jpeg',
      0.95,
    );
  });

  return new Uint8Array(await blob.arrayBuffer());
}

// Renders page 1 for the front, and page 2 (or page 1 again) for the back.
async function rasterizePdfPages(bytes, doubleSided) {
  const doc = await openWithPdfJs(bytes);

  try {
    const front = await renderPdfPage(doc, 1);
    const back = doubleSided ? await renderPdfPage(doc, doc.numPages >= 2 ? 2 : 1) : null;
    return { front, back };
  } finally {
    await doc.destroy();
  }
}

async function inspectFile(bytes) {
  const type = fileType(bytes);
  if (!type) throw new Error("That file isn't a PDF, PNG, or JPG.");

  if (type === 'pdf') {
    const doc = await loadWithPdfLib(bytes);

    if (!doc) {
      const pdfjsDoc = await openWithPdfJs(bytes);
      try {
        if (pdfjsDoc.numPages === 0) throw new Error('That PDF has no pages.');
        const { width, height } = (await pdfjsDoc.getPage(1)).getViewport({ scale: 1 });
        return {
          kind: 'pdf',
          pageCount: pdfjsDoc.numPages,
          widthInches: width / POINTS_PER_INCH,
          heightInches: height / POINTS_PER_INCH,
          encrypted: true,
        };
      } finally {
        await pdfjsDoc.destroy();
      }
    }

    const pages = doc.getPages();
    if (pages.length === 0) throw new Error('That PDF has no pages.');

    const { shownWidth, shownHeight } = pageGeometry(pages[0]);
    return {
      kind: 'pdf',
      pageCount: pages.length,
      widthInches: shownWidth / POINTS_PER_INCH,
      heightInches: shownHeight / POINTS_PER_INCH,
      encrypted: false,
    };
  }

  if (type === 'png') {
    const { width, height } = pngSize(bytes);
    if (!width || !height) throw new Error("Couldn't read that PNG.");
    return { kind: 'png', widthPixels: width, heightPixels: height };
  }

  const { width, height, orientation } = jpegInfo(bytes);
  if (!width || !height) throw new Error("Couldn't read that JPG.");
  const swapAxes = orientation >= 5;
  return {
    kind: 'jpg',
    widthPixels: swapAxes ? height : width,
    heightPixels: swapAxes ? width : height,
  };
}

function drawImageSheet(out, embedded, orientation) {
  const sheet = out.addPage([SHEET_WIDTH, SHEET_HEIGHT]);
  const { width, height } = embedded.size();

  for (const slotX of [0, SLOT_WIDTH]) {
    sheet.drawImage(embedded, imagePlacement(width, height, orientation, slotX));
  }
}

async function drawVectorSheet(out, sourcePage) {
  const sheet = out.addPage([SHEET_WIDTH, SHEET_HEIGHT]);
  const { left, bottom, right, top, rotation, shownWidth, shownHeight } =
    pageGeometry(sourcePage);
  const embedded = await out.embedPage(sourcePage, { left, bottom, right, top });

  for (const slotX of [0, SLOT_WIDTH]) {
    const { x, y, scale } = pagePlacement(shownWidth, shownHeight, rotation, slotX);
    sheet.drawPage(embedded, {
      x,
      y,
      xScale: scale,
      yScale: scale,
      rotate: degrees(-rotation),
    });
  }
}

async function makeTwoSheeter(bytes, { rasterize = false, doubleSided = false } = {}) {
  const type = fileType(bytes);
  if (!type) throw new Error("That file isn't a PDF, PNG, or JPG.");

  const { PDFDocument } = await pdfLibModule();
  const out = await PDFDocument.create();

  if (type === 'pdf') {
    // Encrypted PDFs can't be embedded as vectors, so they are always flattened.
    const sourceDoc = rasterize ? null : await loadWithPdfLib(bytes);

    if (!sourceDoc) {
      const { front, back } = await rasterizePdfPages(bytes, doubleSided);
      drawImageSheet(out, await out.embedJpg(front), 1);
      if (doubleSided) drawImageSheet(out, await out.embedJpg(back), 1);
    } else {
      const pages = sourceDoc.getPages();
      if (pages.length === 0) throw new Error('That PDF has no pages.');

      await drawVectorSheet(out, pages[0]);
      if (doubleSided) {
        // Use page 2 as the back when present; otherwise repeat page 1.
        await drawVectorSheet(out, pages.length >= 2 ? pages[1] : pages[0]);
      }
    }
  } else {
    const embedded = type === 'png' ? await out.embedPng(bytes) : await out.embedJpg(bytes);
    const orientation = type === 'jpg' ? jpegInfo(bytes).orientation : 1;

    drawImageSheet(out, embedded, orientation);
    if (doubleSided) drawImageSheet(out, embedded, orientation);
  }

  out.setTitle('Two-sheeter');
  out.setCreator('Two-Sheeter');
  out.setProducer('pdf-lib');

  return out.save();
}

globalThis.TwoSheeter = Object.freeze({
  POINTS_PER_INCH,
  SLOT_WIDTH,
  SLOT_HEIGHT,
  SHEET_WIDTH,
  SHEET_HEIGHT,
  inspectFile,
  makeTwoSheeter,
});
})();
