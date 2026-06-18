import {
  DocumentViewerSourceService,
  ParsedDocumentSource,
  SourceInput
} from "../services/DocumentViewerSourceService";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import type { PDFDocumentProxy, TextItem } from "pdfjs-dist/types/src/display/api";

export interface DocumentViewerConfig {
  viewerMode: string;
  showBase64Input: boolean;
}

interface ViewerCallbacks {
  onBase64Change: (base64: string) => void;
}

interface PromiseWithResolversResult<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

const promiseCtor = Promise as PromiseConstructor & {
  withResolvers?: <T>() => PromiseWithResolversResult<T>;
};

if (typeof promiseCtor.withResolvers !== "function") {
  promiseCtor.withResolvers = function withResolvers<T>(): PromiseWithResolversResult<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((_resolve, _reject) => {
      resolve = _resolve;
      reject = _reject;
    });

    return { promise, resolve, reject };
  };
}

type AnnotationTool = "pen" | "highlighter" | "eraser";

const ANNOTATION_COLORS = ["#d91f1f", "#2d7ff9", "#2f9e44", "#ff922b", "#8e44ad", "#f06595"];
const DEFAULT_PEN_SIZE = 3;
const DEFAULT_HIGHLIGHT_SIZE = 14;
const DEFAULT_ERASER_SIZE = 20;
const DEFAULT_ZOOM = 100;
const MIN_ZOOM = 50;
const MAX_ZOOM = 300;
const ZOOM_STEP = 10;
const PDF_LOAD_TIMEOUT_MS = 120000; // 2 minutes

try {
  GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";
} catch {
  // Ignore worker setup failures and use non-worker rendering mode.
}

export class DocumentViewerWidget {
  private readonly root: HTMLDivElement;
  private readonly topPanel: HTMLDivElement;
  private readonly topActions: HTMLDivElement;

  private readonly attachButton: HTMLButtonElement;
  private readonly addCurrentButton: HTMLButtonElement;
  private readonly annotateToggleButton: HTMLButtonElement;
  private readonly clearMarksButton: HTMLButtonElement;
  private readonly downloadButton: HTMLButtonElement;
  private readonly expandCollapseButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;

  private readonly fileInput: HTMLInputElement;

  private readonly annotateTools: HTMLDivElement;
  private readonly penButton: HTMLButtonElement;
  private readonly highlighterButton: HTMLButtonElement;
  private readonly eraserButton: HTMLButtonElement;
  private readonly penSizeSelect: HTMLSelectElement;
  private readonly highlightSizeSelect: HTMLSelectElement;
  private readonly eraserSizeSelect: HTMLSelectElement;
  private readonly colorButtons: HTMLButtonElement[];

  private readonly fileInfo: HTMLDivElement;
  private readonly menu: HTMLDivElement;
  private readonly zoomOutButton: HTMLButtonElement;
  private readonly zoomLabel: HTMLDivElement;
  private readonly zoomInButton: HTMLButtonElement;
  private readonly prevPageButton: HTMLButtonElement;
  private readonly pageInput: HTMLInputElement;
  private readonly pageCountLabel: HTMLDivElement;
  private readonly nextPageButton: HTMLButtonElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchButton: HTMLButtonElement;
  private readonly rotateButton: HTMLButtonElement;

  private readonly status: HTMLDivElement;
  private readonly frame: HTMLDivElement;
  private readonly annotationCanvas: HTMLCanvasElement;
  private readonly callbacks: ViewerCallbacks;

  private resizeObserver: ResizeObserver | null = null;
  private objectUrl = "";
  private currentSource: ParsedDocumentSource | null = null;
  private currentKind: "pdf" | "image" | "unsupported" | "none" = "none";
  private pdfDoc: PDFDocumentProxy | null = null;
  private pdfRenderTask: { cancel: () => void; promise: Promise<void> } | null = null;
  private pdfLoadTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private pdfLoadToken = 0;
  private pdfPageCount = 0;
  private pdfPageNumber = 1;
  private zoomPercent = DEFAULT_ZOOM;
  private rotation = 0;
  private expanded = false;
  private annotateEnabled = false;
  private annotationTool: AnnotationTool = "pen";
  private annotationColor = ANNOTATION_COLORS[0];
  private penSize = DEFAULT_PEN_SIZE;
  private highlightSize = DEFAULT_HIGHLIGHT_SIZE;
  private eraserSize = DEFAULT_ERASER_SIZE;
  private hasAnnotations = false;
  private isDrawing = false;
  private searchStatus = "";
  private pdfError = "";
  private viewerMode = "full";

  constructor(container: HTMLDivElement, callbacks: ViewerCallbacks) {
    this.callbacks = callbacks;

    this.root = document.createElement("div");
    this.root.className = "doc-viewer";

    this.topPanel = document.createElement("div");
    this.topPanel.className = "doc-viewer-top-panel";

    this.topActions = document.createElement("div");
    this.topActions.className = "doc-viewer-toolbar";

    this.attachButton = this.createActionButton("Upload File", "Upload a local file", "attach", () => {
      this.fileInput.click();
    });

    this.addCurrentButton = this.createActionButton(
      "Attach",
      "Send current document base64 to Canvas",
      "download",
      () => {
        void this.appendCurrentDocumentToOutput();
      }
    );

    this.closeButton = this.createActionButton("Close", "Close viewer", "close", () => {
      this.clearPreview("No document loaded.");
    });

    this.annotateToggleButton = this.createActionButton("Annotate", "Toggle annotation", "annotate", () => {
      this.annotateEnabled = !this.annotateEnabled;
      this.annotationCanvas.classList.toggle("enabled", this.annotateEnabled);
      this.annotateToggleButton.textContent = this.annotateEnabled ? "Annotating" : "Annotate";
      this.annotateTools.style.display = this.annotateEnabled ? "grid" : "none";
      this.toggleButtons(!!this.currentSource);
    });

    this.clearMarksButton = this.createActionButton("Clear Marks", "Clear annotations", "clear", () => {
      this.clearAnnotations();
    });

    this.downloadButton = this.createActionButton("Download", "Download current file", "download", () => {
      this.downloadCurrentFile();
    });

    this.expandCollapseButton = this.createActionButton("Expand", "Expand viewer", "expand", () => {
      this.expanded = !this.expanded;
      this.root.classList.toggle("expanded", this.expanded);
      this.expandCollapseButton.textContent = this.expanded ? "Collapse" : "Expand";
      this.resizeAnnotationCanvas();
    });

    this.fileInput = document.createElement("input");
    this.fileInput.type = "file";
    this.fileInput.accept = "application/pdf,image/*,.pdf,.jpg,.jpeg,.png,.gif,.bmp,.webp,.tif,.tiff";
    this.fileInput.style.display = "none";
    this.fileInput.addEventListener("change", (event) => {
      void this.onFileSelected(event);
    });

    this.topActions.appendChild(this.attachButton);
    this.topActions.appendChild(this.addCurrentButton);
    this.topActions.appendChild(this.annotateToggleButton);
    this.topActions.appendChild(this.clearMarksButton);
    this.topActions.appendChild(this.downloadButton);
    this.topActions.appendChild(this.expandCollapseButton);
    this.topActions.appendChild(this.closeButton);

    this.topPanel.appendChild(this.topActions);

    this.annotateTools = document.createElement("div");
    this.annotateTools.className = "doc-viewer-annotate-tools";
    this.annotateTools.style.display = "none";

    this.penButton = this.createAnnotateButton("Pen", () => {
      this.annotationTool = "pen";
      this.refreshAnnotationToolState();
    });
    this.penSizeSelect = this.createSelect(["2", "3", "5", "7"], String(DEFAULT_PEN_SIZE), (value) => {
      this.penSize = Number.parseInt(value, 10) || DEFAULT_PEN_SIZE;
    });

    this.highlighterButton = this.createAnnotateButton("Highlighter", () => {
      this.annotationTool = "highlighter";
      this.refreshAnnotationToolState();
    });
    this.highlightSizeSelect = this.createSelect(["10", "14", "18", "24"], String(DEFAULT_HIGHLIGHT_SIZE), (value) => {
      this.highlightSize = Number.parseInt(value, 10) || DEFAULT_HIGHLIGHT_SIZE;
    });

    this.eraserButton = this.createAnnotateButton("Eraser", () => {
      this.annotationTool = "eraser";
      this.refreshAnnotationToolState();
    });
    this.eraserSizeSelect = this.createSelect(["10", "16", "20", "28"], String(DEFAULT_ERASER_SIZE), (value) => {
      this.eraserSize = Number.parseInt(value, 10) || DEFAULT_ERASER_SIZE;
    });

    const palette = document.createElement("div");
    palette.className = "doc-viewer-color-palette";
    this.colorButtons = ANNOTATION_COLORS.map((color) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "doc-viewer-color-dot";
      button.style.backgroundColor = color;
      button.title = `Color ${color}`;
      button.addEventListener("click", () => {
        this.annotationColor = color;
        this.refreshAnnotationToolState();
      });
      palette.appendChild(button);
      return button;
    });

    this.annotateTools.appendChild(this.penButton);
    this.annotateTools.appendChild(this.penSizeSelect);
    this.annotateTools.appendChild(this.highlighterButton);
    this.annotateTools.appendChild(this.highlightSizeSelect);
    this.annotateTools.appendChild(this.eraserButton);
    this.annotateTools.appendChild(this.eraserSizeSelect);
    this.annotateTools.appendChild(palette);

    this.fileInfo = document.createElement("div");
    this.fileInfo.className = "doc-viewer-menu-text";
    this.fileInfo.textContent = "No document loaded";

    this.menu = document.createElement("div");
    this.menu.className = "doc-viewer-menu";

    this.zoomOutButton = this.createMenuButton("-", "Zoom out", () => {
      this.setZoom(this.zoomPercent - ZOOM_STEP);
    });

    this.zoomLabel = document.createElement("div");
    this.zoomLabel.className = "doc-viewer-menu-text";
    this.zoomLabel.textContent = `${DEFAULT_ZOOM}%`;

    this.zoomInButton = this.createMenuButton("+", "Zoom in", () => {
      this.setZoom(this.zoomPercent + ZOOM_STEP);
    });

    this.prevPageButton = this.createMenuButton("<", "Previous page", () => {
      this.goToPage(this.pdfPageNumber - 1);
    });

    this.pageInput = document.createElement("input");
    this.pageInput.className = "doc-viewer-page-input";
    this.pageInput.value = "1";
    this.pageInput.title = "Enter page number";
    this.pageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        const value = Number.parseInt(this.pageInput.value, 10);
        if (Number.isFinite(value)) {
          this.goToPage(value);
        }
      }
    });

    this.pageCountLabel = document.createElement("div");
    this.pageCountLabel.className = "doc-viewer-menu-text";
    this.pageCountLabel.textContent = "/ 0";

    this.nextPageButton = this.createMenuButton(">", "Next page", () => {
      this.goToPage(this.pdfPageNumber + 1);
    });

    this.searchInput = document.createElement("input");
    this.searchInput.className = "doc-viewer-search-input";
    this.searchInput.placeholder = "Search text";
    this.searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        void this.searchInPdf();
      }
    });

    this.searchButton = this.createMenuButton("Find", "Search", () => {
      void this.searchInPdf();
    });

    this.rotateButton = this.createMenuButton("Rotate", "Rotate", () => {
      this.rotation = (this.rotation + 90) % 360;
      if (this.currentKind === "pdf") {
        void this.renderPdfPage();
      } else {
        this.applyImageTransform();
      }
    });

    this.menu.appendChild(this.zoomOutButton);
    this.menu.appendChild(this.zoomLabel);
    this.menu.appendChild(this.zoomInButton);
    this.menu.appendChild(this.prevPageButton);
    this.menu.appendChild(this.pageInput);
    this.menu.appendChild(this.pageCountLabel);
    this.menu.appendChild(this.nextPageButton);
    this.menu.appendChild(this.searchInput);
    this.menu.appendChild(this.searchButton);
    this.menu.appendChild(this.rotateButton);

    this.status = document.createElement("div");
    this.status.className = "doc-viewer-menu-status";
    this.status.textContent = "Upload a local file to preview a document.";

    this.frame = document.createElement("div");
    this.frame.className = "doc-viewer-frame";

    this.annotationCanvas = document.createElement("canvas");
    this.annotationCanvas.className = "doc-viewer-annotation";
    this.annotationCanvas.addEventListener("pointerdown", this.onPointerDown);
    this.annotationCanvas.addEventListener("pointermove", this.onPointerMove);
    this.annotationCanvas.addEventListener("pointerup", this.onPointerUp);
    this.annotationCanvas.addEventListener("pointercancel", this.onPointerUp);

    this.root.appendChild(this.topPanel);
    this.root.appendChild(this.annotateTools);
    this.root.appendChild(this.fileInfo);
    this.root.appendChild(this.menu);
    this.root.appendChild(this.status);
    this.root.appendChild(this.frame);
    this.root.appendChild(this.fileInput);
    container.appendChild(this.root);

    this.refreshAnnotationToolState();
    this.toggleButtons(false);
    this.clearPreview("Upload a local file to preview a document.");

    window.addEventListener("resize", this.onResize);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.resizeAnnotationCanvas();
      });
      this.resizeObserver.observe(this.frame);
    }
  }

  private currentInput: SourceInput = { base64Input: "", mimeType: "", fileName: "" };

  public setConfig(config: DocumentViewerConfig): void {
    this.viewerMode = (config.viewerMode || "full").trim().toLowerCase() || "full";
    const isFullMode = this.viewerMode === "full" || this.viewerMode === "all" || this.viewerMode === "default";
    const isDocumentMode = this.viewerMode === "document" || this.viewerMode === "viewer";
    const isLoadMode = this.viewerMode === "load" || this.viewerMode === "loader";

    // Button visibility based on mode
    this.attachButton.style.display = isDocumentMode ? "none" : "inline-flex";
    this.annotateToggleButton.style.display = isFullMode ? "inline-flex" : "none";
    this.clearMarksButton.style.display = isFullMode ? "inline-flex" : "none";
    this.downloadButton.style.display = isLoadMode ? "none" : "inline-flex";
    this.expandCollapseButton.style.display = isDocumentMode || isLoadMode ? "inline-flex" : "none";
    this.closeButton.style.display = "inline-flex";

    // Disable annotation tools if not in full mode
    if (!isFullMode) {
      this.annotateEnabled = false;
      this.annotationCanvas.classList.remove("enabled");
      this.annotateTools.style.display = "none";
      this.annotateToggleButton.textContent = "Annotate";
    }

    this.updatePdfMenuState();
  }

  public setDocument(input: SourceInput): void {
    this.currentInput = {
      base64Input: input.base64Input || "",
      mimeType: input.mimeType || "",
      fileName: input.fileName || ""
    };

    if (!this.currentInput.base64Input.trim()) {
      this.clearPreview("No document loaded.");
      return;
    }

    try {
      const source = DocumentViewerSourceService.parse(this.currentInput);
      this.revokeObjectUrl();
      this.objectUrl = source.objectUrl;
      this.currentSource = source;
      this.currentKind = source.kind;
      this.fileInfo.textContent = `${source.fileName} (${source.mimeType})`;
      this.zoomPercent = DEFAULT_ZOOM;
      this.rotation = 0;
      this.searchStatus = "";
      this.pdfError = "";
      this.pageInput.value = "1";
      this.hasAnnotations = false;
      this.clearAnnotations();

      if (source.kind === "pdf") {
        this.renderLoadingPreview("Loading PDF...");
        this.setStatus("Loading PDF...");
        void this.loadPdfDocument(source.base64);
      } else {
        this.disposePdfDocument();
        this.pdfPageCount = 0;
        this.pdfPageNumber = 1;
        this.renderNonPdfPreview();
        this.setStatus("");
      }

      this.toggleButtons(true);
    } catch (error) {
      this.clearPreview(error instanceof Error ? error.message : "Unable to load document.");
    }
  }

  public resize(width: number, height: number): void {
    if (width > 0) {
      this.root.style.width = `${width}px`;
    }

    if (height > 0) {
      this.root.style.height = `${height}px`;
      this.frame.style.minHeight = `${Math.max(240, height - 280)}px`;
      this.resizeAnnotationCanvas();
    }
  }

  public destroy(): void {
    this.disposePdfDocument();
    this.revokeObjectUrl();
    this.annotationCanvas.removeEventListener("pointerdown", this.onPointerDown);
    this.annotationCanvas.removeEventListener("pointermove", this.onPointerMove);
    this.annotationCanvas.removeEventListener("pointerup", this.onPointerUp);
    this.annotationCanvas.removeEventListener("pointercancel", this.onPointerUp);
    window.removeEventListener("resize", this.onResize);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  private readonly onResize = (): void => {
    this.resizeAnnotationCanvas();
  };

  private async onFileSelected(event: Event): Promise<void> {
    const inputElement = event.target as HTMLInputElement;
    const file = inputElement.files?.[0];
    inputElement.value = "";
    if (!file) {
      return;
    }

    try {
      const parsed = await DocumentViewerSourceService.createSourceFromFile(file);
      this.currentInput = {
        base64Input: parsed.base64,
        mimeType: parsed.mimeType,
        fileName: parsed.fileName
      };
      this.callbacks.onBase64Change(parsed.base64);
      this.setDocument(this.currentInput);
      this.setStatus(`Loaded ${parsed.fileName}.`);
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : "Unable to load selected file.");
    }
  }

  private async loadPdfDocument(base64: string): Promise<void> {
    this.disposePdfDocument();
    const token = ++this.pdfLoadToken;
    this.pdfPageCount = 0;
    this.pdfPageNumber = 1;
    this.updatePdfMenuState();

    this.pdfLoadTimeoutId = setTimeout(() => {
      if (token !== this.pdfLoadToken || this.pdfDoc) {
        return;
      }

      this.setStatus("PDF loading taking longer than usual. Still loading...");
    }, PDF_LOAD_TIMEOUT_MS);

    try {
      const task = getDocument({
        data: this.decodeBase64ToBytes(base64),
        disableWorker: true
      } as unknown as Parameters<typeof getDocument>[0]);

      const documentProxy = await task.promise;
      if (token !== this.pdfLoadToken) {
        await documentProxy.destroy();
        return;
      }

      if (!documentProxy.numPages || documentProxy.numPages < 1) {
        this.pdfError = "PDF document has no pages.";
        this.setStatus(this.pdfError);
        this.clearPreview("No file present.");
        return;
      }

      this.pdfDoc = documentProxy;
      this.pdfPageCount = documentProxy.numPages || 0;
      this.pdfPageNumber = 1;
      this.pageInput.value = "1";
      this.updatePdfMenuState();
      await this.renderPdfPage();
    } catch (error) {
      if (token !== this.pdfLoadToken) {
        return;
      }

      const detail = error instanceof Error ? error.message : "Unknown error";
      this.pdfError = `PDF viewer unavailable. (${detail})`;
      this.clearPreview("No file present.");
    } finally {
      if (this.pdfLoadTimeoutId) {
        clearTimeout(this.pdfLoadTimeoutId);
        this.pdfLoadTimeoutId = null;
      }
    }
  }

  private async renderPdfPage(): Promise<void> {
    if (!this.pdfDoc) {
      return;
    }

    try {
      if (this.pdfRenderTask) {
        try {
          this.pdfRenderTask.cancel();
        } catch {
          // Ignore cancellation errors.
        }
        this.pdfRenderTask = null;
      }

      const page = await this.pdfDoc.getPage(this.pdfPageNumber);
      const viewport = page.getViewport({
        scale: this.zoomPercent / 100,
        rotation: this.rotation
      });

      this.frame.innerHTML = "";
      const canvasWrap = document.createElement("div");
      canvasWrap.className = "doc-viewer-canvas-wrap";
      const pdfCanvas = document.createElement("canvas");
      pdfCanvas.className = "doc-viewer-pdf-canvas";
      canvasWrap.appendChild(pdfCanvas);
      this.frame.appendChild(canvasWrap);
      this.frame.appendChild(this.annotationCanvas);

      const context = pdfCanvas.getContext("2d");
      if (!context) {
        this.pdfError = "Unable to render selected PDF page.";
        this.renderPdfError();
        return;
      }

      const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
      pdfCanvas.width = Math.floor(viewport.width * deviceScale);
      pdfCanvas.height = Math.floor(viewport.height * deviceScale);
      pdfCanvas.style.width = `${Math.floor(viewport.width)}px`;
      pdfCanvas.style.height = `${Math.floor(viewport.height)}px`;

      context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
      context.clearRect(0, 0, viewport.width, viewport.height);

      const renderTask = page.render({ canvasContext: context, viewport });
      this.pdfRenderTask = renderTask as unknown as { cancel: () => void; promise: Promise<void> };
      await renderTask.promise;
      this.pdfRenderTask = null;
      this.resizeAnnotationCanvas();
      this.updateZoomLabel();
      this.setStatus(this.searchStatus || "");
    } catch (error) {
      const message = error instanceof Error ? error.message.toLowerCase() : "";
      if (message.includes("rendering cancelled") || message.includes("same canvas")) {
        return;
      }

      this.pdfError = "Unable to render selected PDF page.";
      this.renderPdfError();
    }
  }

  private renderNonPdfPreview(): void {
    this.frame.innerHTML = "";

    if (this.currentKind === "image" && this.objectUrl) {
      const image = document.createElement("img");
      image.className = "doc-viewer-image";
      image.src = this.objectUrl;
      image.alt = this.currentInput.fileName || "Document image";
      this.frame.appendChild(image);
      this.frame.appendChild(this.annotationCanvas);
      this.applyImageTransform();
      this.resizeAnnotationCanvas();
      return;
    }

    const unsupported = document.createElement("div");
    unsupported.className = "doc-viewer-empty";
    unsupported.textContent = "Unsupported document type.";
    this.frame.appendChild(unsupported);
  }

  private renderPdfError(): void {
    this.frame.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "doc-viewer-empty";
    empty.textContent = this.pdfError || "Unable to render PDF in this viewer.";
    this.frame.appendChild(empty);
    this.updatePdfMenuState();
  }

  private renderLoadingPreview(message: string): void {
    this.frame.innerHTML = "";
    const loading = document.createElement("div");
    loading.className = "doc-viewer-empty";
    loading.textContent = message;
    this.frame.appendChild(loading);
  }

  private goToPage(value: number): void {
    if (!this.pdfPageCount || !this.pdfDoc) {
      return;
    }

    const clamped = Math.max(1, Math.min(this.pdfPageCount, value));
    this.pdfPageNumber = clamped;
    this.pageInput.value = String(clamped);
    void this.renderPdfPage();
    this.updatePdfMenuState();
  }

  private async searchInPdf(): Promise<void> {
    if (!this.pdfDoc || !this.searchInput.value.trim()) {
      this.searchStatus = "";
      this.setStatus("");
      return;
    }

    const term = this.searchInput.value.trim().toLowerCase();
    const total = this.pdfDoc.numPages || 0;
    if (!total) {
      return;
    }

    this.searchStatus = "Searching...";
    this.setStatus(this.searchStatus);

    for (let step = 0; step < total; step += 1) {
      const pageNumber = ((this.pdfPageNumber - 1 + step) % total) + 1;
      const page = await this.pdfDoc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const text = (textContent.items || [])
        .map((item) => String((item as TextItem).str || ""))
        .join(" ")
        .toLowerCase();

      if (text.includes(term)) {
        this.pdfPageNumber = pageNumber;
        this.pageInput.value = String(pageNumber);
        this.searchStatus = `Found on page ${pageNumber}.`;
        this.setStatus(this.searchStatus);
        await this.renderPdfPage();
        this.updatePdfMenuState();
        return;
      }
    }

    this.searchStatus = "No match found.";
    this.setStatus(this.searchStatus);
  }

  private setZoom(value: number): void {
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
    if (next === this.zoomPercent) {
      return;
    }

    this.zoomPercent = next;
    this.updateZoomLabel();
    if (this.currentKind === "pdf") {
      void this.renderPdfPage();
    } else {
      this.applyImageTransform();
    }
  }

  private applyImageTransform(): void {
    const image = this.frame.querySelector(".doc-viewer-image") as HTMLImageElement | null;
    if (!image) {
      this.updateZoomLabel();
      return;
    }

    const scale = this.zoomPercent / 100;
    image.style.transform = `scale(${scale}) rotate(${this.rotation}deg)`;
    this.updateZoomLabel();
  }

  private clearPreview(message: string): void {
    this.disposePdfDocument();
    this.revokeObjectUrl();
    this.currentSource = null;
    this.currentKind = "none";
    this.pdfPageCount = 0;
    this.pdfPageNumber = 1;
    this.zoomPercent = DEFAULT_ZOOM;
    this.rotation = 0;
    this.searchStatus = "";
    this.pdfError = "";
    this.fileInfo.textContent = "No document loaded";
    this.frame.innerHTML = "";

    const empty = document.createElement("div");
    empty.className = "doc-viewer-empty";
    empty.textContent = "No file loaded.";
    this.frame.appendChild(empty);

    this.clearAnnotations();
    this.annotateEnabled = false;
    this.annotationCanvas.classList.remove("enabled");
    this.annotateToggleButton.textContent = "Annotate";
    this.annotateTools.style.display = "none";

    this.updateZoomLabel();
    this.updatePdfMenuState();
    this.toggleButtons(false);
    this.setStatus(message);
  }

  private setStatus(message: string): void {
    this.status.textContent = message;
  }

  private updateZoomLabel(): void {
    this.zoomLabel.textContent = `${this.zoomPercent}%`;
  }

  private updatePdfMenuState(): void {
    const isPdf = this.currentKind === "pdf" && this.pdfDoc !== null;

    this.pageCountLabel.textContent = `/ ${this.pdfPageCount || 0}`;
    this.prevPageButton.disabled = !isPdf || this.pdfPageNumber <= 1;
    this.nextPageButton.disabled = !isPdf || this.pdfPageNumber >= this.pdfPageCount;
    this.pageInput.disabled = !isPdf;
    this.searchInput.disabled = !isPdf;
    this.searchButton.disabled = !isPdf;
  }



  private toggleButtons(enabled: boolean): void {
    const hasDocument = enabled && !!this.currentSource;

    this.zoomOutButton.disabled = !hasDocument;
    this.zoomInButton.disabled = !hasDocument;
    this.rotateButton.disabled = !hasDocument;
    this.addCurrentButton.disabled = !hasDocument;
    this.annotateToggleButton.disabled = !hasDocument;
    this.clearMarksButton.disabled = !hasDocument || !this.hasAnnotations;
    this.downloadButton.disabled = !hasDocument;
    this.updatePdfMenuState();
  }

  private async appendCurrentDocumentToOutput(): Promise<void> {
    const currentBase64 = (this.currentInput.base64Input || "").trim();
    if (!currentBase64) {
      this.setStatus("No document available to append.");
      return;
    }

    let outputBase64 = currentBase64;
    if (this.hasAnnotations) {
      const annotatedBase64 = this.exportAnnotatedViewAsBase64();
      if (annotatedBase64) {
        outputBase64 = annotatedBase64;
      }
    }

    this.callbacks.onBase64Change(outputBase64);
    this.setStatus(
      this.hasAnnotations
        ? "Annotated document sent to Canvas output."
        : "Current document sent to Canvas output."
    );
  }

  private exportAnnotatedViewAsBase64(): string {
    const annotationLayer = this.annotationCanvas;
    if (!annotationLayer.width || !annotationLayer.height) {
      return "";
    }

    const outputCanvas = document.createElement("canvas");
    outputCanvas.width = annotationLayer.width;
    outputCanvas.height = annotationLayer.height;

    const outputContext = outputCanvas.getContext("2d");
    if (!outputContext) {
      return "";
    }

    const pdfCanvas = this.frame.querySelector(".doc-viewer-pdf-canvas") as HTMLCanvasElement | null;
    if (pdfCanvas && pdfCanvas.width && pdfCanvas.height) {
      outputContext.drawImage(pdfCanvas, 0, 0, outputCanvas.width, outputCanvas.height);
    } else {
      const imageElement = this.frame.querySelector(".doc-viewer-image") as HTMLImageElement | null;
      if (!imageElement) {
        return "";
      }

      outputContext.drawImage(imageElement, 0, 0, outputCanvas.width, outputCanvas.height);
    }

    outputContext.drawImage(annotationLayer, 0, 0, outputCanvas.width, outputCanvas.height);

    const dataUrl = outputCanvas.toDataURL("image/png");
    const separatorIndex = dataUrl.indexOf(",");
    if (separatorIndex < 0 || separatorIndex >= dataUrl.length - 1) {
      return "";
    }

    return dataUrl.slice(separatorIndex + 1);
  }

  private clearAnnotations(): void {
    const context = this.annotationCanvas.getContext("2d");
    if (!context) {
      this.hasAnnotations = false;
      this.toggleButtons(!!this.currentSource);
      return;
    }

    context.clearRect(0, 0, this.annotationCanvas.width, this.annotationCanvas.height);
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    this.hasAnnotations = false;
    this.toggleButtons(!!this.currentSource);
  }

  private refreshAnnotationToolState(): void {
    this.penButton.classList.toggle("active", this.annotationTool === "pen");
    this.highlighterButton.classList.toggle("active", this.annotationTool === "highlighter");
    this.eraserButton.classList.toggle("active", this.annotationTool === "eraser");
    this.colorButtons.forEach((button, index) => {
      button.classList.toggle("active", ANNOTATION_COLORS[index] === this.annotationColor);
    });
  }

  private resizeAnnotationCanvas(): void {
    const rect = this.frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
    const width = Math.floor(rect.width * deviceScale);
    const height = Math.floor(rect.height * deviceScale);

    if (this.annotationCanvas.width !== width || this.annotationCanvas.height !== height) {
      this.annotationCanvas.width = width;
      this.annotationCanvas.height = height;
      this.annotationCanvas.style.width = `${rect.width}px`;
      this.annotationCanvas.style.height = `${rect.height}px`;

      const context = this.annotationCanvas.getContext("2d");
      if (context) {
        context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
        context.lineJoin = "round";
        context.lineCap = "round";
      }
    }
  }

  private applyAnnotationStrokeStyle(context: CanvasRenderingContext2D): void {
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;

    if (this.annotationTool === "pen") {
      context.lineWidth = this.penSize;
      context.strokeStyle = this.annotationColor;
      return;
    }

    if (this.annotationTool === "highlighter") {
      context.lineWidth = this.highlightSize;
      context.strokeStyle = this.annotationColor;
      context.globalAlpha = 0.45;
      return;
    }

    context.lineWidth = this.eraserSize;
    context.globalCompositeOperation = "destination-out";
  }

  private getPoint(event: PointerEvent): { x: number; y: number } {
    const rect = this.annotationCanvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top
    };
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.annotateEnabled) {
      return;
    }

    const context = this.annotationCanvas.getContext("2d");
    if (!context) {
      return;
    }

    this.applyAnnotationStrokeStyle(context);

    const point = this.getPoint(event);
    this.isDrawing = true;
    context.beginPath();
    context.moveTo(point.x, point.y);
    this.annotationCanvas.setPointerCapture(event.pointerId);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.annotateEnabled || !this.isDrawing) {
      return;
    }

    const context = this.annotationCanvas.getContext("2d");
    if (!context) {
      return;
    }

    this.applyAnnotationStrokeStyle(context);

    const point = this.getPoint(event);
    context.lineTo(point.x, point.y);
    context.stroke();
    this.hasAnnotations = true;
    this.toggleButtons(!!this.currentSource);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.annotateEnabled) {
      return;
    }

    this.isDrawing = false;
    if (this.annotationCanvas.hasPointerCapture(event.pointerId)) {
      this.annotationCanvas.releasePointerCapture(event.pointerId);
    }
  };

  private downloadCurrentFile(): void {
    if (!this.currentSource || !this.objectUrl) {
      return;
    }

    const link = document.createElement("a");
    link.href = this.objectUrl;
    link.download = (this.currentSource.fileName || "document").trim() || "document";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  private decodeBase64ToBytes(value: string): Uint8Array {
    const compact = (value || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (!compact) {
      throw new Error("PDF data is empty.");
    }

    const padLength = compact.length % 4;
    const padded = padLength === 0 ? compact : `${compact}${"=".repeat(4 - padLength)}`;
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
  }

  private disposePdfDocument(): void {
    this.pdfLoadToken += 1;

    if (this.pdfLoadTimeoutId) {
      clearTimeout(this.pdfLoadTimeoutId);
      this.pdfLoadTimeoutId = null;
    }

    if (this.pdfRenderTask) {
      try {
        this.pdfRenderTask.cancel();
      } catch {
        // Ignore cancellation errors.
      }
      this.pdfRenderTask = null;
    }

    if (this.pdfDoc) {
      void this.pdfDoc.destroy();
      this.pdfDoc = null;
    }
  }

  private revokeObjectUrl(): void {
    if (this.objectUrl) {
      DocumentViewerSourceService.revokeObjectUrl(this.objectUrl);
      this.objectUrl = "";
    }
  }

  private createActionButton(
    text: string,
    title: string,
    variant: string,
    onClick: () => void
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `doc-viewer-btn ${variant}`;
    button.textContent = text;
    button.title = title;
    button.addEventListener("click", onClick);
    return button;
  }

  private createMenuButton(text: string, title: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "doc-viewer-menu-btn";
    button.textContent = text;
    button.title = title;
    button.addEventListener("click", onClick);
    return button;
  }

  private createAnnotateButton(text: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "doc-viewer-annotate-btn";
    button.textContent = text;
    button.addEventListener("click", onClick);
    return button;
  }

  private createSelect(
    values: string[],
    initialValue: string,
    onChange: (value: string) => void
  ): HTMLSelectElement {
    const select = document.createElement("select");
    select.className = "doc-viewer-annotate-select";
    values.forEach((value) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    });
    select.value = initialValue;
    select.addEventListener("change", () => {
      onChange(select.value);
    });
    return select;
  }
}
