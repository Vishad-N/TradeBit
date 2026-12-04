import { Injectable } from '@nestjs/common';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

// mupdf is ESM-only; this keeps a real dynamic import() when TypeScript compiles to CommonJS.
const dynamicImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<any>;

/** Renders each PDF page to a JPEG, one at a time, so memory stays bounded for large books. */
@Injectable()
export class PdfProcessor {
  async renderPages(file: string, onPage: (pageNumber: number, jpeg: Buffer) => Promise<void>): Promise<number> {
    const mupdf = await dynamicImport('mupdf');
    const scale = Number(process.env.PAGE_RENDER_SCALE) || 1.8;
    const quality = Number(process.env.PAGE_JPEG_QUALITY) || 82;

    // mupdf pulls only the parts of the file it needs, instead of holding the whole PDF in memory.
    const fd = openSync(file, 'r');
    const stream = new mupdf.Stream({
      fileSize: () => fstatSync(fd).size,
      read: (memory: Uint8Array, offset: number, length: number, position: number) => readSync(fd, memory, offset, length, position),
      close: () => undefined, // closed below
    });
    let doc: any;
    try {
      doc = mupdf.Document.openDocument(stream, 'application/pdf');
      if (doc.needsPassword?.()) throw new Error('PDF is password protected');
      const total: number = doc.countPages();
      if (total < 1) throw new Error('PDF has no pages');
      for (let i = 0; i < total; i++) {
        const page = doc.loadPage(i);
        const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
        try {
          await onPage(i + 1, Buffer.from(pixmap.asJPEG(quality, false)));
        } finally {
          pixmap.destroy();
          page.destroy();
        }
      }
      return total;
    } finally {
      doc?.destroy();
      stream.destroy();
      closeSync(fd);
    }
  }
}
