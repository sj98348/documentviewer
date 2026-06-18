export type ViewerDocumentKind = "pdf" | "image" | "unsupported";

export interface ViewerDocumentSource {
  fileName: string;
  mimeType: string;
  base64: string;
  objectUrl: string;
  kind: ViewerDocumentKind;
}

export class DocumentViewerService {
  private static readonly PDF_EXTENSIONS = new Set(["pdf"]);
  private static readonly IMAGE_EXTENSIONS = new Set([
    "jpg",
    "jpeg",
    "png",
    "gif",
    "bmp",
    "webp",
    "tif",
    "tiff"
  ]);

  public static detectKind(fileName: string, mimeType?: string): ViewerDocumentKind {
    const ext = this.getExtension(fileName);
    const normalizedMime = (mimeType || "").trim().toLowerCase();

    if (normalizedMime.includes("pdf") || this.PDF_EXTENSIONS.has(ext)) {
      return "pdf";
    }

    if (normalizedMime.startsWith("image/") || this.IMAGE_EXTENSIONS.has(ext)) {
      return "image";
    }

    return "unsupported";
  }

  public static async createSourceFromFile(file: File): Promise<ViewerDocumentSource> {
    const kind = this.detectKind(file.name, file.type);
    if (kind === "unsupported") {
      throw new Error("Supported files: PDF, JPEG, PNG, TIFF, GIF, BMP, WEBP.");
    }

    const dataUrl = await this.readFileAsDataUrl(file);
    const base64 = this.extractBase64(dataUrl);
    if (!base64) {
      throw new Error("Unable to read selected file.");
    }

    const mimeType = (file.type || this.getMimeTypeFromKind(kind)).trim() || this.getMimeTypeFromKind(kind);
    const objectUrl = this.createObjectUrlFromBase64(base64, mimeType);

    return {
      fileName: file.name,
      mimeType,
      base64,
      objectUrl,
      kind
    };
  }

  public static createSourceFromBase64(
    base64Input: string,
    options?: {
      fileName?: string;
      mimeType?: string;
    }
  ): ViewerDocumentSource {
    const parsed = this.parseBase64Input(base64Input);
    const fileName = (options?.fileName || "manual-input.pdf").trim() || "manual-input.pdf";
    const mimeType = (options?.mimeType || parsed.mimeType || "application/pdf").trim();
    const kind = this.detectKind(fileName, mimeType);

    if (kind === "unsupported") {
      throw new Error("Manual base64 supports PDF and image formats only.");
    }

    if (!parsed.base64) {
      throw new Error("Base64 input is empty or invalid.");
    }

    const objectUrl = this.createObjectUrlFromBase64(parsed.base64, mimeType);
    return {
      fileName,
      mimeType,
      base64: parsed.base64,
      objectUrl,
      kind
    };
  }

  public static createObjectUrlFromBase64(base64: string, mimeType: string): string {
    const compact = (base64 || "").replace(/\s+/g, "").trim();
    if (!compact) {
      throw new Error("File data is empty.");
    }

    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }

    const blob = new Blob([bytes], { type: mimeType || "application/octet-stream" });
    return URL.createObjectURL(blob);
  }

  public static revokeObjectUrl(objectUrl?: string): void {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private static readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Unable to read selected file."));
      reader.readAsDataURL(file);
    });
  }

  private static extractBase64(dataUrl: string): string {
    const parts = (dataUrl || "").split(",");
    return parts.length > 1 ? parts[1] : "";
  }

  private static getExtension(fileName: string): string {
    const normalized = (fileName || "").trim().toLowerCase();
    const index = normalized.lastIndexOf(".");
    if (index < 0 || index === normalized.length - 1) {
      return "";
    }

    return normalized.slice(index + 1);
  }

  private static getMimeTypeFromKind(kind: ViewerDocumentKind): string {
    if (kind === "pdf") {
      return "application/pdf";
    }

    if (kind === "image") {
      return "image/png";
    }

    return "application/octet-stream";
  }

  private static parseBase64Input(value: string): { base64: string; mimeType: string } {
    const trimmed = (value || "").trim().replace(/^"|"$/g, "");
    if (!trimmed) {
      return { base64: "", mimeType: "" };
    }

    const unescaped = trimmed.replace(/\\\//g, "/").replace(/\s+/g, "");
    const dataUrlMatch = unescaped.match(/^data:([^;]+);base64,(.+)$/i);
    if (dataUrlMatch) {
      return {
        mimeType: dataUrlMatch[1] || "",
        base64: this.normalizeBase64(dataUrlMatch[2] || "")
      };
    }

    return {
      mimeType: "",
      base64: this.normalizeBase64(unescaped)
    };
  }

  private static normalizeBase64(value: string): string {
    const compact = (value || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (!compact) {
      return "";
    }

    const padLength = compact.length % 4;
    return padLength === 0 ? compact : `${compact}${"=".repeat(4 - padLength)}`;
  }
}