import { useEffect, useRef, useState } from 'react';
import { getDocument, PDFWorker, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import Worker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';
import { citationPosition, type EvidenceCitation } from '../evidence';

export default function PdfPreview({ bytes, citation }: { bytes: Uint8Array; citation?: EvidenceCitation }) {
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState<number | null>(100);
  const canvas = useRef<HTMLCanvasElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const minZoom = 25;
  const maxZoom = 250;
  const target = citation ? citationPosition('pdf', citation) : undefined;

  function changeZoom(step: number) {
    const surface = canvas.current;
    const viewport = frame.current;
    if (!surface || !viewport || !viewport.clientWidth) return;
    const fittedWidth = Math.min(viewport.clientWidth, viewport.clientHeight * surface.width / surface.height);
    const current = zoom ?? (fittedWidth / viewport.clientWidth * 100);
    setZoom(Math.round(Math.min(maxZoom, Math.max(minZoom, current + step))));
  }

  function openPage(nextPage: number) {
    setPage(nextPage);
    frame.current?.scrollTo(0, 0);
  }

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
    if (document && target !== undefined && target <= document.numPages) {
      setPage(target);
      frame.current?.scrollTo(0, 0);
    }
  }, [citation, document, target]);

  useEffect(() => {
    const surface = canvas.current;
    if (!document || !surface) return;
    let active = true;
    let rendering: RenderTask | undefined;
    setError('');
    void document.getPage(page).then((source) => {
      if (!active) return;
      const original = source.getViewport({ scale: 1 });
      const scale = Math.min(3, 2400 / Math.max(original.width, original.height));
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
          {target !== undefined && target > document.numPages && <p role="status">The cited page is outside this file.</p>}
          <div className="preview-controls pdf-controls">
            <div className="preview-control-group" role="group" aria-label="PDF pages">
              <button className="secondary" disabled={page === 1} onClick={() => openPage(page - 1)}>Previous</button>
              <label>Page <select value={page} onChange={(event) => openPage(Number(event.target.value))}>
                {Array.from({ length: document.numPages }, (_, index) =>
                  <option key={index} value={index + 1}>{index + 1}</option>)}
              </select> of {document.numPages}</label>
              <button className="secondary" disabled={page === document.numPages}
                onClick={() => openPage(page + 1)}>Next</button>
            </div>
            <div className="preview-control-group" role="group" aria-label="PDF zoom">
              <button className="secondary" aria-pressed={zoom === 100} onClick={() => setZoom(100)}>Fit Width</button>
              <button className="secondary" aria-pressed={zoom === null} onClick={() => setZoom(null)}>Fit Page</button>
              <button className="secondary" aria-label="Zoom Out" title="Zoom Out" disabled={zoom === minZoom}
                onClick={() => changeZoom(-25)}>−</button>
              <button className="secondary" aria-label="Zoom In" title="Zoom In" disabled={zoom === maxZoom}
                onClick={() => changeZoom(25)}>+</button>
            </div>
          </div>
          <div className={zoom === null ? 'pdf-page-frame fit-page' : 'pdf-page-frame'} ref={frame}
            role="region" aria-label="PDF page view" tabIndex={0}>
            <canvas key={page} ref={canvas} className="pdf-page" aria-label={`PDF page ${page}`}
              style={zoom === null ? undefined : { width: `${zoom}%` }} />
          </div>
        </>
      )}
    </>
  );
}
