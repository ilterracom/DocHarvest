# DocHarvest Confluence Exporter (Chrome Extension)

Chrome extension for exporting a Confluence page tree (starting from the current page) into local files.

Author: Yauhen Panimatchanka  
Organization: ILERRA.COM  
Website: https://ilerra.com

## What it does

- Starts from the currently opened Confluence page.
- Traverses all descendant pages.
- Exports each page as:
  - Markdown (`.md`) when content is simple.
  - PDF (`.pdf`) when content is complex (images/tables/macros/attachments/rich media).
- Keeps Confluence-like hierarchy:
  - page file is created at current level
  - child pages are placed into a folder with the same page stem
- Rewrites links inside exported Markdown so internal Confluence links point to local files with correct relative paths.
- Generates both:
  - `index.md` (text tree)
  - `toc.html` (clickable local navigation page with `source` link to original Confluence URL)
- Produces one ZIP archive per export run.

## Supported modes

- `Auto`: Markdown for simple pages, PDF fallback for complex pages.
- `Markdown only`: force Markdown for every page.
- `PDF only`: force PDF for every page.

## Installation (developer mode)

1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this folder:
   - `/Users/yauhen.panimatchanka/Documents/GitHub/DocHarvest`

## How to use

1. Log in to Confluence in Chrome.
2. Open the root page in a Space from which you want to export descendants.
3. Click the extension icon.
4. Select export mode.
5. Click **Export Current Tree**.
6. Wait for completion and save the generated ZIP (Chrome prompts once where to save).

Archive name:

- `<root-title>-<timestamp>.zip`

After download, extract the ZIP and open `toc.html` from the extracted folder.

Archive content structure:

- `<root-title>-<timestamp>/index.md`
- `<root-title>-<timestamp>/toc.html`
- `<root-title>-<timestamp>/<Root Page>__<ID>.md`
- `<root-title>-<timestamp>/<Root Page>__<ID>/<Child Page>__<ID>.pdf`

## Internal link behavior

- For Markdown exports, links to known Confluence pages are rewritten to local relative paths.
- For PDF exports, generated PDF links are provided by Confluence PDF rendering.
  - In many cases they still point to Confluence URLs.
  - `index.md` and `toc.html` keep a complete local navigation map for the exported set.
  - `toc.html` adds explicit `source` links to original Confluence pages.

## Notes and limitations

- Uses authenticated browser session cookies from your current Chrome login.
- Primary tree traversal API is:
  - `/rest/api/content/{rootId}/descendant/page`
- If unavailable, extension falls back to recursive child traversal:
  - `/rest/api/content/{id}/child/page`
- Very large trees may take noticeable time.
- PDF endpoint availability depends on Confluence setup/permissions.
- ZIP is assembled in-memory in the extension service worker; very large exports can use substantial memory.

## Files

- `manifest.json` - extension manifest (MV3)
- `popup.html`, `popup.css`, `popup.js` - popup UI
- `background.js` - export orchestration, crawling, rewriting, downloads
- `content.js` - context detection + HTML->Markdown conversion + complexity analysis
