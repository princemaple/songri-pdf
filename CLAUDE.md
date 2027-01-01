# songri-pdf

Browser PDF tools (Angular, zoneless) built on MuPDF.js. Files are read locally; nothing is uploaded. Served at `pdf.songri.com`.

## Commands

Use bun for everything: `bun run start`, `bun run build`, `bun test`, `bun run lint`, `bun run fmt`. `bun run deploy` builds and deploys with `cf`.

## Layout

- `src/app/pdf/engine.ts`: everything that needs MuPDF. Runs in `pdf.worker.ts`, and directly in `engine.test.ts`.
- `src/app/pdf/model.ts`: pages and marks (text, image, cover), and the worker requests.
- `src/app/pdf/lines.ts`: finds the text on a page that can be edited, split by style and by gaps.
- `src/app/pdf/content.ts`: reads a page as letters, rules, colours and pictures, for the Office export.
- `src/app/pdf/compress.ts`: redraws pictures that are sharper than needed.
- `src/app/office/`: PDF to Word and Excel. `grid.ts` finds tables drawn with lines, `layout.ts` finds the others and sorts the rest into text, `word.ts` and `excel.ts` write the files as plain XML (no library). Only imported dynamically.
- `src/app/page-view.ts`: draws a page with its marks, for thumbnails and for editing.
- `src/app/app.component.ts`: the page list, undo, the editor and the downloads.
- `src/app/strings.ts`: all copy, in Chinese and English. Keep both complete.

## Notes

- Every export goes through `Engine.compose`. Pages from one file without covers keep comments, form fields and bookmarks. Otherwise pages are copied from a baked file, because copying a page drops its annotations.
- A cover must remove what is under it (`applyRedactions`), not only hide it. Dropped pages must leave nothing in the file. Both are tested.
- Editing text removes the original with a thin redaction strip (`removeText`), so lines close above and below stay, and draws a text mark in its place. Fonts are MuPDF's built-in ones, stretched to the original width; the original fonts are usually subsets. Put text in with `[textContent]`: a space the formatter adds shows up under `whitespace-pre`.
- No backend: everything runs in the browser. Do not add a server or an upload.
- Excel cells become numbers only if nothing is lost (`numbers.ts`): codes such as 00123 and unclear formats stay text.
- After changing `office/`, open the results in LibreOffice or Office: both are strict about the order of XML elements, and the tests do not check that.
- A mark keeps the coordinates of the page as it was turned when the mark was made; `turnMatrix` converts.
- The AGPL asks a public site to offer its source: keep the repo public and `SOURCE_URL` in `app.component.ts` pointing at it, and push before deploying.
