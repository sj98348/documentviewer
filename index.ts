import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { IInputs, IOutputs } from "./generated/ManifestTypes";
import { DocumentViewerComponent } from "./components/DocumentViewerReact";

export class documentviewer implements ComponentFramework.StandardControl<IInputs, IOutputs> {
    private container!: HTMLDivElement;
    private root!: Root;
    private notifyOutputChanged!: () => void;
    private documentBase64Output = "";
    private lastDocumentSignature = "";
    private lastConfigSignature = "";
    private componentRef = React.createRef<{ getAnnotatedBase64: () => Promise<string> }>();

    constructor() {
        // Empty constructor required by PCF runtime.
    }

    public init(
        context: ComponentFramework.Context<IInputs>,
        notifyOutputChanged: () => void,
        state: ComponentFramework.Dictionary,
        container: HTMLDivElement
    ): void {
        this.notifyOutputChanged = notifyOutputChanged;
        this.container = container;
        this.container.classList.add("pcf-document-viewer-root");
        this.root = createRoot(this.container);
        this.updateView(context);
    }

    public updateView(context: ComponentFramework.Context<IInputs>): void {
        const rawBase64 = context.parameters.documentBase64.raw || "";
        const rawMimeType = context.parameters.documentMimeType.raw || "";
        const rawFileName = context.parameters.documentFileName.raw || "";
        const viewerMode = context.parameters.viewerMode.raw || "";
        const showBase64Input = context.parameters.showBase64Input.raw;

        const nextConfig = {
            viewerMode,
            showBase64Input: showBase64Input === null ? true : Boolean(showBase64Input)
        };

        const configSignature = JSON.stringify(nextConfig);
        const documentSignature = `${rawBase64}|${rawMimeType}|${rawFileName}`;
        const nextDocument = {
            base64Input: rawBase64,
            mimeType: rawMimeType,
            fileName: rawFileName
        };

        const width = context.mode.allocatedWidth || 1000;
        const height = context.mode.allocatedHeight || 800;

        console.log("[PCF-documentviewer] Rendering with width:", width, "height:", height);

        const element = React.createElement(DocumentViewerComponent, {
            ref: this.componentRef,
            config: nextConfig,
            input: nextDocument,
            callbacks: {
                onBase64Change: (base64) => {
                    this.documentBase64Output = base64 || "";
                    this.notifyOutputChanged();
                }
            },
            width,
            height
        });

        this.root.render(element);

        if (documentSignature !== this.lastDocumentSignature) {
            this.lastDocumentSignature = documentSignature;
        }

        if (configSignature !== this.lastConfigSignature) {
            this.lastConfigSignature = configSignature;
        }
    }

    public getOutputs(): IOutputs {
        return {
            documentBase64Output: this.documentBase64Output
        };
    }

    public destroy(): void {
        this.root.unmount();
    }
}
