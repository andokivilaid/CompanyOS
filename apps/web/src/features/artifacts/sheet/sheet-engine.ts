'use client';

import { getSheetsWasmModule } from '@extend-ai/react-xlsx/internal';
import { setWasmSource } from '@extend-ai/react-xlsx/vanilla';

import type { SheetEngine } from './sheet-workbook';

// The grid and these helpers share one engine per page. Its WebAssembly is served from
// `public/` (`scripts/copy-viewer-wasm.mjs`), the same file the Files viewer loads.
let source: Promise<SheetEngine> | null = null;

/** The workbook engine, loaded once (about 2 MB over the wire, compiled on first use). */
export function loadSheetEngine(): Promise<SheetEngine> {
  if (!source) {
    try {
      setWasmSource(new URL('/react-xlsx/duke_sheets_wasm_bg.wasm', window.location.origin).href);
    } catch {
      // Already initialized in this page (the Files viewer ran first): the source is fixed.
    }
    source = (getSheetsWasmModule() as Promise<unknown> as Promise<SheetEngine>).catch(
      (err: unknown) => {
        source = null;
        throw err;
      },
    );
  }
  return source;
}
