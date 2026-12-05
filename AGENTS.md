# Two-Sheeter — handoff notes

## What this is

A static, client-side web tool in `two-sheeter/` for a user who sometimes receives full-page 8.5 × 11 in flyers and needs a **two-sheeter**: one **landscape 11 × 8.5 in** sheet (792 × 612 pt) with two side-by-side copies in **5.5 × 8.5 in** slots.

Inputs: **PDF, PNG, or JPG/JPEG**, page 1 only (plus page 2 as an optional back). Output: one-page PDF, or a two-page PDF when **Double-sided** is checked, auto-downloaded as `<input-name>-two-sheeter.pdf` (or `…-two-sheeter-double-sided.pdf`).

No server, upload, build step, or framework. Intended for GitHub Pages or any static host. `pdf-lib` and `pdf.js` are loaded from pinned jsDelivr CDN URLs; runtime internet access is required.

Current status: implemented and working; tested for the cases listed below.

## Files

- `two-sheeter/index.html` — UI only: drag/drop + file picker, file info, “Flatten to 300 DPI” checkbox (PDF only), “Double-sided” checkbox, convert button, status, download link. Loads `converter.js` with a classic `<script src>`, then an inline module script reads `window.TwoSheeter`. If that global is missing, it shows an error instead of failing silently.
- `two-sheeter/version.js` — tiny classic script that sets `globalThis.TwoSheeterBuild` (`version`, `commit`, `builtAt`). The committed copy is a dev fallback; the Pages workflow rewrites it in `_site/` with the run number, commit SHA, and UTC build time. `index.html` shows it in the footer and tolerates the global being absent.
- `two-sheeter/converter.js` — all conversion logic. **A classic script, not an ES module**: no `import`/`export`, wrapped in an IIFE, and exposing `globalThis.TwoSheeter`. pdf-lib and pdf.js are loaded lazily with dynamic `import()` from the CDN and cached. No DOM access except the optional raster path (`document.createElement('canvas')`). Don't turn it back into a module: browsers block module imports of local files on `file://`, which made the page silently do nothing when opened from disk.
- No `package.json`, tests, or build tooling. The sibling `infra/` directory is unrelated, and `/Users/jose/dev/np` is not currently a git repo.

## Public API (`globalThis.TwoSheeter`, set by `converter.js`)

In Deno: `await import('./converter.js'); const { inspectFile, makeTwoSheeter } = globalThis.TwoSheeter;`

- `inspectFile(bytes)` → `{ kind: 'pdf', pageCount, widthInches, heightInches, encrypted }` or `{ kind: 'png'|'jpg', widthPixels, heightPixels }`.
  - Detects type from magic bytes.
  - PDF and JPEG dimensions are rotation/EXIF-display aware; PNG uses raw IHDR dimensions.
  - Throws for unsupported or malformed input, and for PDFs that need a password to open.
  - `encrypted: true` means the PDF opens without a password but has security restrictions (pdf-lib can't read it); it was inspected with pdf.js and will always be flattened.
- `makeTwoSheeter(bytes, { rasterize = false, doubleSided = false })` → `Uint8Array` containing the output PDF (two pages when `doubleSided`).
- Constants: `POINTS_PER_INCH = 72`, `SLOT_WIDTH = 396`, `SLOT_HEIGHT = 612`, `SHEET_WIDTH = 792`, `SHEET_HEIGHT = 612`.

## Conversion behavior

### PDF, vector path (default)

1. Load with pdf-lib.
2. Use page 1 as the front; in double-sided mode page 2 is the back, or page 1 again when the PDF has only one page.
3. Use the normalized **CropBox** clipped to the MediaBox (falls back to the MediaBox if they don't overlap).
4. Embed the page content once with `pdf-lib`’s `embedPage`.
5. Draw it twice at `x = 0` and `x = 396`, uniformly fit and centered. A letter-size (8.5 × 11) flyer fits the 5.5 × 8.5 slot width, becoming 5.5 × 7.12 in, with white bands above and below.
6. Apply the stored `/Rotate` (0/90/180/270) in the draw transform. All four orientations were verified. Non-multiples of 90 are treated as 0, like pdf.js.
7. Preserves vectors/text/fonts. Note: `embedPage` copies page content only; annotations, links, and form fields are not preserved.

### PDF, raster path (`rasterize: true`, UI checkbox, or forced for encrypted PDFs)

Encrypted PDFs: `loadWithPdfLib` returns `null` when pdf-lib reports encryption, or when it fails to parse and the bytes contain `/Encrypt`. Those PDFs always take this path, including owner-password/permission-only PDFs, which are common for exported flyers. PDFs that need a user password fail with “That PDF needs a password to open…”. pdf.js is loaded once and cached (`loadPdfJs`).

1. Dynamically import `pdfjs-dist@4.10.38` and its worker from jsDelivr (only when this option is used).
2. Render page 1 (the front) with `intent: 'print'` to a canvas; in double-sided mode also render page 2, or page 1 again when the PDF has only one page.
3. Pick the render scale so the placed image is effectively **300 DPI on the final sheet**, not necessarily 300 DPI relative to the source page. Letter input produces about 1650 × 2136 px.
4. Flatten onto white, export JPEG at quality 0.95, embed once, draw twice per side.
5. CropBox, page rotation, and annotations are handled by pdf.js.

### Images (PNG/JPG)

1. Detect type from magic bytes.
2. Direct-embed original bytes with `embedPng` / `embedJpg` (preserves JPEG/CMYK/ICC quality; no canvas re-encode).
3. Uniformly fit and center in each 5.5 × 8.5 slot.
4. JPEG EXIF Orientation 1–8 is honored via the draw transform (rotation + mirroring), implemented in `jpegInfo` / `exifOrientation` / `imagePlacement`.
5. PNG orientation metadata is not parsed; it assumes orientation 1.
6. The flatten checkbox is hidden/ignored for images because they are already raster.

### Double-sided (`doubleSided: true`, UI checkbox)

1. Adds a second output page with the same 11 × 8.5 layout, placed behind the front when the sheet is printed duplex.
2. PDF: the back is page 2 when the PDF has two or more pages; otherwise page 1 is repeated. Applies to both the vector and raster paths.
3. Images: the same image is placed on both sides.
4. The back uses the same left/right slot positions with no extra 180° flip. The UI tells the user to print with **flip on short edge**: because the sheet is landscape, that is the book-style flip that keeps the back copies upright and top-aligned. Long-edge would print them upside down. Output filename gains a `-double-sided` suffix.

## UI behavior / assumptions

- Page 1 is always the front; multi-page PDFs show “using page 1 of N”. In double-sided mode page 2 becomes the back, and the hint under the checkbox says which page it will use.
- All inputs are scaled uniformly to fit their 5.5 × 8.5 slot and centered; nothing is stretched. Because an 8.5 × 11 flyer does not match the 5.5 × 8.5 slot aspect ratio, copies are letterboxed with white bands above and below.
- The flatten checkbox appears only after a PDF is inspected. The user's own choice persists across file selections. For an encrypted PDF it is forced on and disabled, with a note; the user's choice comes back for the next file.
- The double-sided checkbox appears for every supported input. Its hint explains the back (page 2, repeated page 1, or the same image) and tells the user to print with flip on short edge. The user's choice persists across file selections.
- Async work is tagged with a selection counter: a slower inspect, or a conversion still running when a new file is picked, is discarded instead of updating the UI or downloading under the wrong name.
- Output is always landscape 11 × 8.5 in: one page, or two (front/back) when double-sided.
- Everything runs in the browser; nothing is uploaded.
- Works both served over HTTP(S) and opened directly from disk (`file://`, e.g. double-clicking `index.html`), as long as `converter.js` sits next to it. Both modes were verified in Chrome, including the pdf.js raster path.

## Deployment

Push the contents of `two-sheeter/` (`index.html` + `version.js` + `converter.js`) together to a static host, or just share the files in one folder. Both CDNs must be reachable at runtime.

This repo (`minutetominute/pdf-tools`) has its site at the repo root, so there is no bundler or real build step. Two ways to publish with GitHub Pages:

- **GitHub Actions (recommended):** `.github/workflows/pages.yml` runs on pushes to `main` (or manually via **Run workflow**). It copies `index.html` + `converter.js` into `_site/`, writes a build-stamped `version.js` (run number + short SHA + UTC time), uploads it with `actions/upload-pages-artifact`, and deploys with `actions/deploy-pages`. One-time setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
- **Deploy from branch:** **Settings → Pages → Deploy from branch → `main` → `/ (root)`**. This publishes the repo root, including `AGENTS.md` and `.github/` (harmless but not needed).

## Testing notes

- No committed tests. During development, conversion logic was tested with **Deno** (available on this machine; no global node/npm):
  - `deno run -A` can import `converter.js` (then use `globalThis.TwoSheeter`) for `inspectFile` and non-raster `makeTwoSheeter`, including PDFs and images.
  - The raster path needs a real browser. E2E was done with Deno + `npm:puppeteer-core` against installed Chrome, serving the folder via in-process `Deno.serve`.
- Outputs were rendered with PyMuPDF (in an ephemeral `/tmp` venv) and checked for page size (792 × 612), image DPI, and all 8 EXIF orientations.
- Local preview: serve the folder over HTTP, e.g. `python3 -m http.server -d /Users/jose/dev/np/two-sheeter` or `Deno.serve`. If starting a background server from an agent shell, verify it is actually listening; an in-process server worked reliably.
- Encrypted fixtures (owner-only AES-256 with object streams, owner-only RC4, user-password) were made with PyMuPDF (`doc.save(..., encryption=..., owner_pw=..., permissions=...)`); qpdf is not installed.
- Test fixtures used (likely still in `/tmp/two-sheeter-test`, but ephemeral): letter portrait, landscape with `/Rotate 90`, offset CropBox, PNG, JPEG, progressive JPEG, CMYK JPEG, EXIF orientations 1–8, and flattened/rasterized variants.

## Known gaps / possible next steps

- No general page selector; page 1 is always the front, and page 2 is used only as the double-sided back.
- Output is fixed to landscape letter (two 5.5 × 8.5 slots); no full-size copies on 17 × 11 tabloid.
- Vector path drops annotations, links, form fields, and other page-level extras.
- Rasterization is hard-coded to 300 DPI JPEG 0.95.
- PNG EXIF/eXIf orientation is ignored.
- Raster path depends on the pdf.js CDN and worker; no local vendoring/offline fallback.
- Headless Firefox couldn't be driven from the agent shell (Puppeteer launch fails, and plain `firefox --headless` never starts a content process inside the sandbox). Browser E2E is Chrome-only.
- No downsampling for very large images.
- No UI for output order, cut marks, gaps, or bleed.
