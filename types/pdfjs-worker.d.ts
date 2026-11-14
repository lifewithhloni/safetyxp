// pdfjs-dist ships no type declarations for its worker module. It is imported only for its side
// effect (setting globalThis.pdfjsWorker) in services/ai/document-analysis.service.ts.
declare module "pdfjs-dist/legacy/build/pdf.worker.mjs" {
  export const WorkerMessageHandler: unknown;
}
