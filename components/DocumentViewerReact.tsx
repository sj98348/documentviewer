import * as React from "react";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import type { PDFDocumentProxy, TextItem } from "pdfjs-dist/types/src/display/api";
import {
  DocumentViewerSourceService,
  ParsedDocumentSource,
  SourceInput
} from "../services/DocumentViewerSourceService";

// Constants
const ANNOTATION_COLORS = ["#d91f1f", "#2d7ff9", "#2f9e44", "#ff922b", "#8e44ad", "#f06595"];
const DEFAULT_PEN_SIZE = 3;
const DEFAULT_HIGHLIGHT_SIZE = 14;
const DEFAULT_ERASER_SIZE = 20;
const DEFAULT_ZOOM = 100;
const MIN_ZOOM = 50;
const MAX_ZOOM = 300;
const ZOOM_STEP = 10;

type AnnotationTool = "pen" | "highlighter" | "eraser";

interface AnnotationPoint {
  x: number;
  y: number;
}

interface AnnotationStroke {
  tool: AnnotationTool;
  color: string;
  size: number;
  points: AnnotationPoint[];
}

interface DocumentViewerConfig {
  viewerMode: string;
  showBase64Input: boolean;
}

interface ViewerCallbacks {
  onBase64Change: (base64: string) => void;
}

interface DocumentViewerProps {
  config: DocumentViewerConfig;
  input: SourceInput;
  callbacks: ViewerCallbacks;
  width: number;
  height: number;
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

// Setup PDF.js worker
try {
  GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";
} catch {
  // Worker setup failed - canvas rendering will continue
}

export const DocumentViewerComponent = React.forwardRef<
  { getAnnotatedBase64: () => Promise<string> },
  DocumentViewerProps
>(({ config, input, callbacks, width, height }, ref) => {
  // Refs
  const frameRef = React.useRef<HTMLDivElement | null>(null);
  const annotationCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const pdfCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const imageRef = React.useRef<HTMLImageElement | null>(null);
  const pdfRenderTaskRef = React.useRef<{ cancel: () => void; promise: Promise<void> } | null>(null);
  const isDrawingRef = React.useRef(false);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const pageStrokesRef = React.useRef<Record<number, AnnotationStroke[]>>({});
  const currentStrokeRef = React.useRef<AnnotationStroke | null>(null);

  // PDF State
  const [pdfDoc, setPdfDoc] = React.useState<PDFDocumentProxy | null>(null);
  const [pdfPageCount, setPdfPageCount] = React.useState(0);
  const [pdfPageNumber, setPdfPageNumber] = React.useState(1);
  const [pageInput, setPageInput] = React.useState("1");
  const [pdfError, setPdfError] = React.useState("");

  // Viewer State
  const [zoomPercent, setZoomPercent] = React.useState(DEFAULT_ZOOM);
  const [rotation, setRotation] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);
  const [autoFitEnabled, setAutoFitEnabled] = React.useState(true);

  // Annotation State
  const [annotateEnabled, setAnnotateEnabled] = React.useState(false);
  const [annotationTool, setAnnotationTool] = React.useState<AnnotationTool>("pen");
  const [annotationColor, setAnnotationColor] = React.useState(ANNOTATION_COLORS[0]);
  const [penSize, setPenSize] = React.useState(DEFAULT_PEN_SIZE);
  const [highlightSize, setHighlightSize] = React.useState(DEFAULT_HIGHLIGHT_SIZE);
  const [eraserSize, setEraserSize] = React.useState(DEFAULT_ERASER_SIZE);
  const [hasAnnotations, setHasAnnotations] = React.useState(false);

  // Search State
  const [searchText, setSearchText] = React.useState("");
  const [searchStatus, setSearchStatus] = React.useState("");
  const [status, setStatus] = React.useState("Upload a local file to preview a document.");
  const [currentKind, setCurrentKind] = React.useState<"pdf" | "image" | "unsupported" | "none">("none");
  const [currentSource, setCurrentSource] = React.useState<ParsedDocumentSource | null>(null);
  const [objectUrl, setObjectUrl] = React.useState("");
  const [currentInput, setCurrentInputState] = React.useState<SourceInput>({
    base64Input: "",
    mimeType: "",
    fileName: ""
  });

  // Utility: Decode base64 to bytes
  const decodeBase64ToBytes = React.useCallback((value: string): Uint8Array => {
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
  }, []);

  // Set document and parse source
  const setDocumentFromInput = React.useCallback(
    (inp: SourceInput) => {
      setCurrentInputState(inp);
      const base64Str = (inp.base64Input || "").trim();

      if (!base64Str) {
        setStatus("No document loaded.");
        setCurrentSource(null);
        setCurrentKind("none");
        setPdfDoc(null);
        setObjectUrl("");
        return;
      }

      try {
        const source = DocumentViewerSourceService.parse(inp);
        setObjectUrl(source.objectUrl);
        setCurrentSource(source);
        setCurrentKind(source.kind);
        setZoomPercent(DEFAULT_ZOOM);
        setRotation(0);
        setSearchStatus("");
        setPdfError("");
        setPageInput("1");
        setHasAnnotations(false);

        if (source.kind === "pdf") {
          setStatus("Loading PDF...");
        } else {
          setStatus("");
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unable to load document.";
        setStatus(msg);
        setCurrentSource(null);
        setCurrentKind("none");
      }
    },
    []
  );

  // Effect: Update document when input changes
  React.useEffect(() => {
    setDocumentFromInput(input);
  }, [input, setDocumentFromInput]);

  // Effect: Load PDF document
  React.useEffect(() => {
    if (!currentSource || currentKind !== "pdf") {
      setPdfDoc(null);
      setPdfPageCount(0);
      setPdfPageNumber(1);
      setPageInput("1");
      setZoomPercent(DEFAULT_ZOOM);
      setRotation(0);
      setSearchStatus("");
      setPdfError("");
      setHasAnnotations(false);
      setAutoFitEnabled(true);
      pageStrokesRef.current = {};
      currentStrokeRef.current = null;
      return;
    }

    let active = true;
    const loadDocument = async () => {
      try {
        // Clear saved annotations when loading a new PDF
        pageStrokesRef.current = {};
        currentStrokeRef.current = null;
        
        setPdfError("");
        const bytes = decodeBase64ToBytes(currentSource.base64);
        
        let documentProxy: PDFDocumentProxy | null = null;
        const loadingTask = getDocument({
          data: bytes,
          disableWorker: true
        } as unknown as Parameters<typeof getDocument>[0]);
        
        const promiseValue = (loadingTask as unknown as { promise?: unknown }).promise || loadingTask;
        documentProxy = await (promiseValue as Promise<PDFDocumentProxy>);

        if (!active) {
          await documentProxy.destroy();
          return;
        }

        if (!documentProxy.numPages || documentProxy.numPages < 1) {
          setPdfDoc(null);
          setPdfPageCount(0);
          setPdfError("PDF document has no pages.");
          setStatus("PDF has no pages.");
          return;
        }

        setPdfDoc(documentProxy);
        setPdfPageCount(documentProxy.numPages || 0);
        setPdfPageNumber(1);
        setPageInput("1");
        setStatus("");
      } catch (error) {
        if (!active) return;
        
        setPdfDoc(null);
        setPdfPageCount(0);
        const detail = error instanceof Error ? error.message : "Unknown error";
        setPdfError(`PDF viewer unavailable. (${detail})`);
        setStatus(detail);
      }
    };

    void loadDocument();

    return () => {
      active = false;
    };
  }, [currentKind, currentSource, decodeBase64ToBytes]);

  // Effect: Render PDF page
  React.useEffect(() => {
    if (!pdfDoc || !pdfCanvasRef.current) {
      return;
    }

    let cancelled = false;
    const renderPage = async () => {
      try {
        if (pdfRenderTaskRef.current) {
          try {
            pdfRenderTaskRef.current.cancel();
          } catch {
            // Ignore
          }
          pdfRenderTaskRef.current = null;
        }

        const page = await pdfDoc.getPage(pdfPageNumber);
        if (cancelled) {
          return;
        }

        const canvas = pdfCanvasRef.current;
        if (!canvas) {
          return;
        }

        const baseViewport = page.getViewport({ scale: 1, rotation });
        let effectiveZoom = zoomPercent;

        if (autoFitEnabled && frameRef.current) {
          const frameWidth = Math.max(frameRef.current.clientWidth - 24, 100);
          const fitZoom = Math.floor((frameWidth / baseViewport.width) * 100);
          effectiveZoom = Math.max(MIN_ZOOM, Math.min(DEFAULT_ZOOM, fitZoom));
          if (effectiveZoom !== zoomPercent) {
            setZoomPercent(effectiveZoom);
          }
        }

        const scale = effectiveZoom / 100;
        const viewport = page.getViewport({ scale, rotation });
        const context = canvas.getContext("2d");
        if (!context) {
          return;
        }

        const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
        canvas.width = Math.floor(viewport.width * deviceScale);
        canvas.height = Math.floor(viewport.height * deviceScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
        context.clearRect(0, 0, viewport.width, viewport.height);

        const renderTask = page.render({ canvasContext: context, viewport });
        pdfRenderTaskRef.current = renderTask as unknown as {
          cancel: () => void;
          promise: Promise<void>;
        };

        await renderTask.promise;

        if (pdfRenderTaskRef.current === renderTask) {
          pdfRenderTaskRef.current = null;
        }

        if (frameRef.current) {
          frameRef.current.scrollTop = 0;
        }
      } catch (error) {
        if (cancelled) {
          return;
        }

        const message = error instanceof Error ? error.message.toLowerCase() : "";
        if (message.includes("rendering cancelled") || message.includes("same canvas")) {
          return;
        }

        setPdfError("Unable to render selected PDF page.");
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      if (pdfRenderTaskRef.current) {
        try {
          pdfRenderTaskRef.current.cancel();
        } catch {
          // Ignore
        }
        pdfRenderTaskRef.current = null;
      }
    };
  }, [autoFitEnabled, pdfDoc, pdfPageNumber, zoomPercent, rotation]);

  // Effect: Sync page input
  React.useEffect(() => {
    setPageInput(String(pdfPageNumber));
  }, [pdfPageNumber]);

  const normalizeRotation = React.useCallback((value: number) => ((value % 360) + 360) % 360, []);

  const mapScreenToDocumentPoint = React.useCallback(
    (xNorm: number, yNorm: number): AnnotationPoint => {
      const angle = normalizeRotation(rotation);
      if (angle === 90) {
        return { x: yNorm, y: 1 - xNorm };
      }
      if (angle === 180) {
        return { x: 1 - xNorm, y: 1 - yNorm };
      }
      if (angle === 270) {
        return { x: 1 - yNorm, y: xNorm };
      }
      return { x: xNorm, y: yNorm };
    },
    [normalizeRotation, rotation]
  );

  const mapDocumentToScreenPoint = React.useCallback(
    (point: AnnotationPoint): AnnotationPoint => {
      const angle = normalizeRotation(rotation);
      if (angle === 90) {
        return { x: 1 - point.y, y: point.x };
      }
      if (angle === 180) {
        return { x: 1 - point.x, y: 1 - point.y };
      }
      if (angle === 270) {
        return { x: point.y, y: 1 - point.x };
      }
      return { x: point.x, y: point.y };
    },
    [normalizeRotation, rotation]
  );

  const getAnnotationKey = React.useCallback(() => (currentKind === "pdf" ? pdfPageNumber : 0), [currentKind, pdfPageNumber]);

  const renderStoredAnnotations = React.useCallback(() => {
    const canvas = annotationCanvasRef.current;
    if (!canvas) {
      return;
    }

    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }

    const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
    const displayWidth = Math.max(canvas.clientWidth, 1);
    const displayHeight = Math.max(canvas.clientHeight, 1);
    context.setTransform(deviceScale, 0, 0, deviceScale, 0, 0);
    context.clearRect(0, 0, displayWidth, displayHeight);

    const key = getAnnotationKey();
    const strokes = pageStrokesRef.current[key] || [];
    for (const stroke of strokes) {
      context.beginPath();
      context.lineJoin = "round";
      context.lineCap = "round";
      context.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
      context.globalAlpha = stroke.tool === "highlighter" ? 0.45 : 1;
      context.strokeStyle = stroke.color;
      context.lineWidth = stroke.size;

      for (let i = 0; i < stroke.points.length; i += 1) {
        const mapped = mapDocumentToScreenPoint(stroke.points[i]);
        const x = mapped.x * displayWidth;
        const y = mapped.y * displayHeight;
        if (i === 0) {
          context.moveTo(x, y);
        } else {
          context.lineTo(x, y);
        }
      }
      context.stroke();
    }

    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    setHasAnnotations(strokes.length > 0);
  }, [getAnnotationKey, mapDocumentToScreenPoint]);

  // Effect: Resize annotation canvas to match rendered document region
  const resizeCanvas = React.useCallback(() => {
    const frame = frameRef.current;
    const canvas = annotationCanvasRef.current;
    if (!frame || !canvas) {
      return;
    }

    const target = currentKind === "pdf"
      ? pdfCanvasRef.current
      : currentKind === "image"
        ? imageRef.current
        : null;

    if (!target) {
      return;
    }

    const displayWidth = Math.max(target.clientWidth || target.getBoundingClientRect().width, 1);
    const displayHeight = Math.max(target.clientHeight || target.getBoundingClientRect().height, 1);
    const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
    const width = Math.floor(displayWidth * deviceScale);
    const height = Math.floor(displayHeight * deviceScale);

    canvas.style.left = `${target.offsetLeft}px`;
    canvas.style.top = `${target.offsetTop}px`;
    canvas.style.width = `${displayWidth}px`;
    canvas.style.height = `${displayHeight}px`;

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    renderStoredAnnotations();
  }, [currentKind, renderStoredAnnotations]);

  React.useEffect(() => {
    resizeCanvas();
    const onResize = () => resizeCanvas();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [resizeCanvas, expanded, currentSource?.objectUrl, pdfPageNumber, zoomPercent, rotation]);

  React.useEffect(() => {
    renderStoredAnnotations();
    isDrawingRef.current = false;
    currentStrokeRef.current = null;
  }, [renderStoredAnnotations, pdfPageNumber, rotation, currentKind]);

  // Effect: Global pointer/mouse up to reset drawing if Canvas app swallows the event
  React.useEffect(() => {
    const resetDrawing = () => {
      isDrawingRef.current = false;
      currentStrokeRef.current = null;
    };
    window.addEventListener("pointerup", resetDrawing);
    window.addEventListener("mouseup", resetDrawing);
    return () => {
      window.removeEventListener("pointerup", resetDrawing);
      window.removeEventListener("mouseup", resetDrawing);
    };
  }, []);

  // Annotation: Apply stroke style
  const applyAnnotationStrokeStyle = React.useCallback(
    (context: CanvasRenderingContext2D) => {
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = 1;

      if (annotationTool === "pen") {
        context.lineWidth = penSize;
        context.strokeStyle = annotationColor;
        return;
      }

      if (annotationTool === "highlighter") {
        context.lineWidth = highlightSize;
        context.strokeStyle = annotationColor;
        context.globalAlpha = 0.45;
        return;
      }

      context.lineWidth = eraserSize;
      context.globalCompositeOperation = "destination-out";
    },
    [annotationColor, annotationTool, eraserSize, highlightSize, penSize]
  );

  // Annotation: Get point
  const getPoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = annotationCanvasRef.current;
    if (!canvas) {
      return { x: 0, y: 0 };
    }
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top
    };
  };

  // Annotation: Pointer down
  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!annotateEnabled) {
      return;
    }

    // Force-reset any stuck drawing state from Canvas app event interception
    isDrawingRef.current = false;

    event.preventDefault();
    event.stopPropagation();

    const context = annotationCanvasRef.current?.getContext("2d");
    const canvas = annotationCanvasRef.current;
    if (!context || !canvas) {
      return;
    }

    applyAnnotationStrokeStyle(context);

    const point = getPoint(event);
    const rect = canvas.getBoundingClientRect();
    const xNorm = rect.width > 0 ? point.x / rect.width : 0;
    const yNorm = rect.height > 0 ? point.y / rect.height : 0;
    const documentPoint = mapScreenToDocumentPoint(xNorm, yNorm);
    const strokeSize = annotationTool === "pen"
      ? penSize
      : annotationTool === "highlighter"
        ? highlightSize
        : eraserSize;

    const stroke: AnnotationStroke = {
      tool: annotationTool,
      color: annotationColor,
      size: strokeSize,
      points: [documentPoint]
    };

    const key = getAnnotationKey();
    if (!pageStrokesRef.current[key]) {
      pageStrokesRef.current[key] = [];
    }
    pageStrokesRef.current[key].push(stroke);
    currentStrokeRef.current = stroke;

    isDrawingRef.current = true;
    context.beginPath();
    context.moveTo(point.x, point.y);
  };

  // Annotation: Pointer move
  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!annotateEnabled || !isDrawingRef.current) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const context = annotationCanvasRef.current?.getContext("2d");
    const canvas = annotationCanvasRef.current;
    if (!context || !canvas) {
      return;
    }

    applyAnnotationStrokeStyle(context);

    const point = getPoint(event);
    const rect = canvas.getBoundingClientRect();
    const xNorm = rect.width > 0 ? point.x / rect.width : 0;
    const yNorm = rect.height > 0 ? point.y / rect.height : 0;
    const documentPoint = mapScreenToDocumentPoint(xNorm, yNorm);
    if (currentStrokeRef.current) {
      currentStrokeRef.current.points.push(documentPoint);
    }

    context.lineTo(point.x, point.y);
    context.stroke();
    setHasAnnotations(true);
  };

  // Annotation: Pointer up
  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!annotateEnabled) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    isDrawingRef.current = false;
    currentStrokeRef.current = null;
  };

  // Clear annotations
  const clearAnnotations = () => {
    const canvas = annotationCanvasRef.current;
    if (!canvas) {
      return;
    }

    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }

    context.clearRect(0, 0, canvas.width, canvas.height);
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    
    // Also clear saved annotations for current page
    pageStrokesRef.current[getAnnotationKey()] = [];
    
    setHasAnnotations(false);
    setAutoFitEnabled(true);
  };

  // PDF Navigation
  const goToPage = React.useCallback(
    (value: number) => {
      if (!pdfPageCount) {
        return;
      }
      const clamped = Math.max(1, Math.min(pdfPageCount, value));
      setPdfPageNumber(clamped);
    },
    [pdfPageCount]
  );

  // PDF Search
  const searchInPdf = React.useCallback(async () => {
    if (!pdfDoc || !searchText.trim()) {
      setSearchStatus("");
      return;
    }

    const term = searchText.trim().toLowerCase();
    const total = pdfDoc.numPages || 0;
    if (!total) {
      return;
    }

    setSearchStatus("Searching...");
    for (let step = 0; step < total; step += 1) {
      const pageNumber = ((pdfPageNumber - 1 + step) % total) + 1;
      const page = await pdfDoc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const text = (textContent.items || [])
        .map((item) => String((item as TextItem).str || ""))
        .join(" ")
        .toLowerCase();

      if (text.includes(term)) {
        setPdfPageNumber(pageNumber);
        setSearchStatus(`Found on page ${pageNumber}.`);
        return;
      }
    }

    setSearchStatus("No match found.");
  }, [pdfDoc, pdfPageNumber, searchText]);

  // Download file
  const downloadCurrentFile = React.useCallback(() => {
    if (!currentSource || !objectUrl) {
      return;
    }

    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = (currentSource.fileName || "document").trim() || "document";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, [currentSource, objectUrl]);

  // File selection
  const onFileSelected = React.useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) {
        return;
      }

      try {
        const parsed = await DocumentViewerSourceService.createSourceFromFile(file);
        const newInput = {
          base64Input: parsed.base64,
          mimeType: parsed.mimeType,
          fileName: parsed.fileName
        };
        setCurrentInputState(newInput);
        setDocumentFromInput(newInput);
        setStatus(`Loaded ${parsed.fileName}.`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unable to load selected file.";
        setStatus(msg);
      }

      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [setDocumentFromInput]
  );

  // Get annotated base64
  const getAnnotatedBase64 = React.useCallback(async (): Promise<string> => {
    if (!hasAnnotations) {
      return currentInput.base64Input || "";
    }

    const annotationCanvas = annotationCanvasRef.current;
    if (!annotationCanvas) {
      return currentInput.base64Input || "";
    }

    if (currentKind === "pdf" && pdfCanvasRef.current) {
      const mergedCanvas = document.createElement("canvas");
      mergedCanvas.width = pdfCanvasRef.current.width;
      mergedCanvas.height = pdfCanvasRef.current.height;
      const mergedContext = mergedCanvas.getContext("2d");

      if (mergedContext) {
        mergedContext.drawImage(pdfCanvasRef.current, 0, 0);
        mergedContext.drawImage(annotationCanvas, 0, 0);

        const dataUrl = mergedCanvas.toDataURL("image/png");
        const base64 = dataUrl.split(",")[1] || "";
        return base64;
      }
    }

    if (currentKind === "image" && imageRef.current) {
      const imageElement = imageRef.current;
      const mergedCanvas = document.createElement("canvas");
      mergedCanvas.width = annotationCanvas.width;
      mergedCanvas.height = annotationCanvas.height;

      const mergedContext = mergedCanvas.getContext("2d");
      if (mergedContext) {
        const deviceScale = Math.max(window.devicePixelRatio || 1, 1);
        const imageWidth = Math.max(imageElement.clientWidth, 1);
        const imageHeight = Math.max(imageElement.clientHeight, 1);

        // Reproduce image transform used in the UI so annotation coordinates align in export.
        mergedContext.save();
        mergedContext.scale(deviceScale, deviceScale);
        mergedContext.scale(zoomPercent / 100, zoomPercent / 100);
        mergedContext.rotate((rotation * Math.PI) / 180);
        mergedContext.drawImage(imageElement, 0, 0, imageWidth, imageHeight);
        mergedContext.restore();

        mergedContext.drawImage(annotationCanvas, 0, 0);

        const dataUrl = mergedCanvas.toDataURL("image/png");
        const base64 = dataUrl.split(",")[1] || "";
        return base64;
      }
    }

    return currentInput.base64Input || "";
  }, [hasAnnotations, currentInput.base64Input, currentKind, rotation, zoomPercent]);

  // Expose ref methods
  React.useImperativeHandle(ref, () => ({
    getAnnotatedBase64
  }), [getAnnotatedBase64]);

  // Append current document
  const appendCurrentDocument = React.useCallback(async () => {
    if (!currentInput.base64Input.trim()) {
      setStatus("No document available to append.");
      return;
    }

    let outputBase64 = currentInput.base64Input;
    let outputMimeType = currentInput.mimeType;
    let outputFileName = currentInput.fileName;
    const wasAnnotated = hasAnnotations;

    if (hasAnnotations) {
      const annotatedBase64 = await getAnnotatedBase64();
      if (annotatedBase64) {
        outputBase64 = annotatedBase64;
        outputMimeType = "image/png";
        outputFileName = currentInput.fileName
          ? `${currentInput.fileName.replace(/\.[^.]+$/, "")}_annotated.png`
          : "annotated_document.png";
      }
    }

    // Reload viewer with the annotated image so user sees what was sent
    const newInput: SourceInput = {
      base64Input: outputBase64,
      mimeType: outputMimeType,
      fileName: outputFileName
    };
    setDocumentFromInput(newInput);

    // Clear annotation canvas since marks are now baked into the image
    const annotationCanvas = annotationCanvasRef.current;
    if (annotationCanvas) {
      const ctx = annotationCanvas.getContext("2d");
      if (ctx) {
        ctx.clearRect(0, 0, annotationCanvas.width, annotationCanvas.height);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
      }
    }
    
    // Clear all saved page annotations
    pageStrokesRef.current = {};
    currentStrokeRef.current = null;

    callbacks.onBase64Change(outputBase64);
    setStatus(
      wasAnnotated
        ? "Annotated document sent to Canvas output."
        : "Current document sent to Canvas output."
    );
  }, [currentInput, hasAnnotations, callbacks, getAnnotatedBase64, setDocumentFromInput]);

  // Close
  const closeViewer = () => {
    setCurrentInputState({ base64Input: "", mimeType: "", fileName: "" });
    setPdfDoc(null);
    setCurrentSource(null);
    setCurrentKind("none");
    pageStrokesRef.current = {};
    currentStrokeRef.current = null;
    setHasAnnotations(false);
    setStatus("No document loaded.");
    if (objectUrl) {
      DocumentViewerSourceService.revokeObjectUrl(objectUrl);
      setObjectUrl("");
    }
  };

  // Mode visibility logic
  const isFullMode = config.viewerMode === "full" || config.viewerMode === "all" || config.viewerMode === "default";
  const isDocumentMode = config.viewerMode === "document" || config.viewerMode === "viewer";
  const isLoadMode = config.viewerMode === "load" || config.viewerMode === "loader";

  const showUpload = !isDocumentMode;
  const showAnnotate = isFullMode;
  const showClearMarks = isFullMode;
  const showDownload = !isLoadMode;
  const showExpandCollapse = isDocumentMode || isLoadMode;

  return (
    <div className={`doc-viewer ${expanded ? "expanded" : ""}`} style={{ width, height }}>
      <div className="doc-viewer-top-panel">
        <div className="doc-viewer-toolbar">
          {showUpload && (
            <button
              type="button"
              className="doc-viewer-btn attach"
              onClick={() => {
                console.log("[DocumentViewer] Upload button clicked, file input ref:", fileInputRef.current);
                fileInputRef.current?.click();
              }}
            >
              Upload File
            </button>
          )}

          {showUpload && (
            <button
              type="button"
              className="doc-viewer-btn download"
              onClick={appendCurrentDocument}
              disabled={!currentSource}
            >
              Attach
            </button>
          )}

          {showAnnotate && (
            <>
              <button
                type="button"
                className="doc-viewer-btn annotate"
                onClick={() => setAnnotateEnabled((prev) => !prev)}
                disabled={!currentSource}
              >
                {annotateEnabled ? "Annotating" : "Annotate"}
              </button>

              {hasAnnotations && (
                <button
                  type="button"
                  className="doc-viewer-btn clear"
                  onClick={clearAnnotations}
                >
                  Clear Marks
                </button>
              )}
            </>
          )}

          {showDownload && (
            <button
              type="button"
              className="doc-viewer-btn download"
              onClick={downloadCurrentFile}
              disabled={!currentSource}
            >
              Download
            </button>
          )}

          {showExpandCollapse && (
            <button
              type="button"
              className="doc-viewer-btn expand"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "Collapse" : "Expand"}
            </button>
          )}

          <button
            type="button"
            className="doc-viewer-btn close"
            onClick={closeViewer}
          >
            Close
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,image/*,.pdf,.jpg,.jpeg,.png,.gif,.bmp,.webp,.tif,.tiff"
            style={{ display: "none" }}
            onChange={onFileSelected}
          />
        </div>
      </div>

      {showAnnotate && annotateEnabled && (
        <div className="doc-viewer-annotate-tools">
          <button
            type="button"
            className={`doc-viewer-annotate-btn ${annotationTool === "pen" ? "active" : ""}`}
            onClick={() => setAnnotationTool("pen")}
          >
            Pen
          </button>
          <select
            className="doc-viewer-annotate-select"
            value={penSize}
            onChange={(e) => setPenSize(Number.parseInt(e.target.value, 10) || 3)}
          >
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="5">5</option>
            <option value="7">7</option>
          </select>

          <button
            type="button"
            className={`doc-viewer-annotate-btn ${annotationTool === "highlighter" ? "active" : ""}`}
            onClick={() => setAnnotationTool("highlighter")}
          >
            Highlighter
          </button>
          <select
            className="doc-viewer-annotate-select"
            value={highlightSize}
            onChange={(e) => setHighlightSize(Number.parseInt(e.target.value, 10) || 14)}
          >
            <option value="10">10</option>
            <option value="14">14</option>
            <option value="18">18</option>
            <option value="24">24</option>
          </select>

          <button
            type="button"
            className={`doc-viewer-annotate-btn ${annotationTool === "eraser" ? "active" : ""}`}
            onClick={() => setAnnotationTool("eraser")}
          >
            Eraser
          </button>
          <select
            className="doc-viewer-annotate-select"
            value={eraserSize}
            onChange={(e) => setEraserSize(Number.parseInt(e.target.value, 10) || 20)}
          >
            <option value="10">10</option>
            <option value="16">16</option>
            <option value="20">20</option>
            <option value="28">28</option>
          </select>

          <div className="doc-viewer-color-palette">
            {ANNOTATION_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                className={`doc-viewer-color-dot ${annotationColor === color ? "active" : ""}`}
                style={{ backgroundColor: color }}
                onClick={() => setAnnotationColor(color)}
                title={`Color ${color}`}
              />
            ))}
          </div>
        </div>
      )}

      <div className="doc-viewer-menu-text" style={{ padding: "4px 8px" }}>
        {currentSource && `${currentSource.fileName} (${currentSource.mimeType})`}
      </div>

      <div className="doc-viewer-menu" style={{ display: "flex", gap: "4px", padding: "4px" }}>
        <button
          type="button"
          className="doc-viewer-menu-btn"
          onClick={() => setZoomPercent((z) => Math.max(MIN_ZOOM, z - ZOOM_STEP))}
          disabled={!currentSource}
        >
          -
        </button>
        <div className="doc-viewer-menu-text">{zoomPercent}%</div>
        <button
          type="button"
          className="doc-viewer-menu-btn"
          onClick={() => setZoomPercent((z) => Math.min(MAX_ZOOM, z + ZOOM_STEP))}
          disabled={!currentSource}
        >
          +
        </button>

        {currentKind === "pdf" && (
          <>
            <button
              type="button"
              className="doc-viewer-menu-btn"
              onClick={() => goToPage(pdfPageNumber - 1)}
              disabled={!pdfDoc || pdfPageNumber <= 1}
            >
              &lt;
            </button>
            <input
              type="number"
              className="doc-viewer-page-input"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const val = Number.parseInt(pageInput, 10);
                  if (Number.isFinite(val)) {
                    goToPage(val);
                  }
                }
              }}
              disabled={!pdfDoc}
            />
            <div className="doc-viewer-menu-text">/ {pdfPageCount}</div>
            <button
              type="button"
              className="doc-viewer-menu-btn"
              onClick={() => goToPage(pdfPageNumber + 1)}
              disabled={!pdfDoc || pdfPageNumber >= pdfPageCount}
            >
              &gt;
            </button>

            <input
              type="text"
              className="doc-viewer-search-input"
              placeholder="Search text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void searchInPdf();
                }
              }}
              disabled={!pdfDoc}
            />
            <button
              type="button"
              className="doc-viewer-menu-btn"
              onClick={() => void searchInPdf()}
              disabled={!pdfDoc}
            >
              Find
            </button>
          </>
        )}

        <button
          type="button"
          className="doc-viewer-menu-btn"
          onClick={() => setRotation((r) => (r + 90) % 360)}
          disabled={!currentSource}
        >
          Rotate
        </button>
      </div>

      <div className="doc-viewer-menu-status">{status}</div>

      {config.showBase64Input && (
        <div style={{ padding: "6px 8px" }}>
          <textarea
            value={currentInput.base64Input || ""}
            readOnly
            rows={4}
            style={{ width: "100%", resize: "vertical" }}
            aria-label="Base64 output"
          />
        </div>
      )}

      <div className="doc-viewer-frame" ref={frameRef}>
        {pdfError && (
          <div className="doc-viewer-empty">{pdfError}</div>
        )}

        {!pdfError && currentKind === "none" && (
          <div className="doc-viewer-empty">No file loaded.</div>
        )}

        {!pdfError && currentKind === "image" && objectUrl && (
          <img
            ref={imageRef}
            src={objectUrl}
            alt={currentSource?.fileName || "Document"}
            className="doc-viewer-image"
            style={{
              transform: `scale(${zoomPercent / 100}) rotate(${rotation}deg)`,
              transformOrigin: "top left"
            }}
          />
        )}

        {!pdfError && currentKind === "pdf" && (
          <canvas
            ref={pdfCanvasRef}
            className="doc-viewer-pdf-canvas"
            style={{ maxWidth: "100%", height: "auto" }}
          />
        )}

        <canvas
          ref={annotationCanvasRef}
          className={`doc-viewer-annotation ${annotateEnabled ? "enabled" : ""}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={() => { isDrawingRef.current = false; }}
          style={{
            cursor: annotateEnabled ? "crosshair" : "default"
          }}
        />
      </div>
    </div>
  );
});

DocumentViewerComponent.displayName = "DocumentViewerComponent";
