import { useEffect, useRef, useState } from 'react';
import { getDocument, PDFWorker, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import Worker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';

export default function PdfPreview({ bytes }: { bytes: Uint8Array }) {
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const port = new Worker();
    const worker = PDFWorker.create({ port });
    const task = getDocument({ data: bytes.slice(), worker, useSystemFonts: true });
    let active = true;
    port.addEventListener('error', () => {
      if (active) setError('Could not start the PDF viewer.');
    });
    void task.promise.then((pdf) => {
      if (active) setDocument(pdf);
    }).catch(() => {
      if (active) setError('Could not open this PDF. It may be damaged or password protected.');
    });
    return () => {
      active = false;
      void task.destroy().catch(() => {}).finally(() => {
        worker.destroy();
        port.terminate();
      });
    };
  }, [bytes]);

  useEffect(() => {
    const surface = canvas.current;
    if (!document || !surface) return;
    let active = true;
    let rendering: RenderTask | undefined;
    setError('');
    void document.getPage(page).then((source) => {
      if (!active) return;
      const original = source.getViewport({ scale: 1 });
      const scale = Math.min(2, 1800 / Math.max(original.width, original.height));
      const viewport = source.getViewport({ scale });
      surface.width = Math.ceil(viewport.width);
      surface.height = Math.ceil(viewport.height);
      rendering = source.render({ canvas: surface, viewport });
      return rendering.promise;
    }).catch(() => {
      if (active) setError('Could not render this PDF page.');
    });
    return () => {
      active = false;
      rendering?.cancel();
    };
  }, [document, page]);

  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!document && !error && <p role="status">Opening PDF…</p>}
      {document && (
        <>
          <div className="preview-controls">
            <button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
            <label>Page <select value={page} onChange={(event) => setPage(Number(event.target.value))}>
              {Array.from({ length: document.numPages }, (_, index) =>
                <option key={index} value={index + 1}>{index + 1}</option>)}
            </select> of {document.numPages}</label>
            <button className="secondary" disabled={page === document.numPages}
              onClick={() => setPage(page + 1)}>Next</button>
          </div>
          <canvas key={page} ref={canvas} className="pdf-page" aria-label={`PDF page ${page}`} />
        </>
      )}
    </>
  );
}
