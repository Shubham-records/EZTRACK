// Makes one PNG image from the bill PDF. WhatsApp gets this image. The PDF is only for download.
// pdf.js loads on the first click only. Its worker is a file of our own site, not of a CDN.

const IMAGE_WIDTH = 1600;
// iOS Safari cannot make a canvas with more pixels than this.
const MAX_PIXELS = 16_000_000;
const TIME_LIMIT_MS = 20_000;

/**
 * @param {Blob}        pdfBlob
 * @param {AbortSignal} [signal] — stops the work when the user closes the bill
 * @returns {Promise<Blob>} PNG. Rejects on an error, after the time limit or on a stop.
 */
export async function pdfToPngBlob(pdfBlob, signal) {
    let stop;
    const stopped = new Promise((_, reject) => { stop = reject; });
    let done = false;
    let worker;
    let pdfWorker;
    let task;
    const canvases = [];
    const newCanvas = (width, height) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvases.push(canvas);
        return canvas;
    };
    // After a stop, the work must not make more canvases or workers.
    const step = async (promise) => {
        const value = await promise;
        if (done) throw new Error('The bill image work stopped');
        return value;
    };

    const draw = async () => {
        // The legacy build also runs on older phone browsers.
        const pdfjs = await step(import('pdfjs-dist/legacy/build/pdf.mjs'));
        const data = new Uint8Array(await step(pdfBlob.arrayBuffer()));
        const workerUrl = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString();
        // One new worker for each image. pdf.js keeps a failed worker of its own for all
        // later tries, so we do not let it make one.
        worker = new Worker(workerUrl, { type: 'module' });
        worker.addEventListener('error', () => stop(new Error('The PDF worker did not load')));
        pdfWorker = new pdfjs.PDFWorker({ port: worker });
        task = pdfjs.getDocument({ data, worker: pdfWorker });

        const pdf = await step(task.promise);
        const pages = [];
        for (let n = 1; n <= pdf.numPages; n += 1) pages.push(await step(pdf.getPage(n)));

        const sizes = pages.map((page) => page.getViewport({ scale: 1 }));
        const area = sizes.reduce((sum, s) => sum + (IMAGE_WIDTH * IMAGE_WIDTH * s.height) / s.width, 0);
        const width = Math.floor(IMAGE_WIDTH * Math.min(1, Math.sqrt(MAX_PIXELS / area)));
        const viewports = pages.map((page, i) => page.getViewport({ scale: width / sizes[i].width }));

        // The pages go one below the other.
        const image = newCanvas(width, viewports.reduce((sum, v) => sum + Math.floor(v.height), 0));
        const ctx = image.getContext('2d');

        let top = 0;
        for (let i = 0; i < pages.length; i += 1) {
            const sheet = newCanvas(width, Math.floor(viewports[i].height));
            // 'print' does not wait for animation frames, so a hidden tab does not stop the work.
            await step(pages[i].render({ canvas: sheet, viewport: viewports[i], intent: 'print' }).promise);
            ctx.drawImage(sheet, 0, top);
            top += sheet.height;
            sheet.width = 0;
        }

        return new Promise((resolve, reject) => {
            image.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG failed'))), 'image/png');
        });
    };

    const cancel = () => stop(new DOMException('The share was cancelled', 'AbortError'));
    const timer = setTimeout(() => stop(new Error('The bill image took too long')), TIME_LIMIT_MS);
    signal?.addEventListener('abort', cancel);
    try {
        if (signal?.aborted) cancel();
        return await Promise.race([stopped, signal?.aborted ? stopped : draw()]);
    } finally {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        // No await: a dead worker gives no answer.
        task?.destroy().catch(() => {});
        pdfWorker?.destroy();
        worker?.terminate();
        canvases.forEach((canvas) => { canvas.width = 0; });
    }
}
