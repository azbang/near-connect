import { EventEmitter } from "../helpers/events";
import { uuid4 } from "../helpers/uuid";
import { IframeWalletPopup } from "../popups/IframeWalletPopup";

import getIframeCode from "./code";
import SandboxExecutor from "./executor";

class IframeExecutor {
  readonly origin: string;
  disposed = false;

  private iframe = document.createElement("iframe");
  private events = new EventEmitter<{ close: {} }>();
  private popup: IframeWalletPopup;

  private handler: (event: MessageEvent<any>) => void;
  private readyPromiseResolve!: (value: void) => void;
  readonly readyPromise = new Promise<void>((resolve) => {
    this.readyPromiseResolve = resolve;
  });

  constructor(readonly executor: SandboxExecutor, code: string, onMessage: (iframe: IframeExecutor, event: MessageEvent) => void, cspNonce?: string) {
    this.origin = uuid4();
    this.handler = (event: MessageEvent<any>) => {
      if (event.data.origin !== this.origin) return;
      if (event.data.method === "wallet-ready") {
        this.executor.connector.logger?.log(`wallet-ready received for "${this.executor.manifest.name}"`);
        this.readyPromiseResolve();
      }
      if (event.data.method === "wallet-error") {
        // Report-only: a stray unhandled rejection (analytics, an optional
        // feature probe) must not fail an otherwise working wallet. Readiness
        // is bounded by the ready fallback timeout in the executor instead.
        const message = `wallet-error for "${this.executor.manifest.name}": ${event.data.error}`;
        console.error(`[near-connect] ${message}`);
        this.executor.connector.logger?.error?.(message);
      }
      onMessage(this, event);
    };

    window.addEventListener("message", this.handler);

    const iframeAllowedPermissions = [];
    if (this.executor.checkPermissions("usb")) iframeAllowedPermissions.push("usb *;");
    if (this.executor.checkPermissions("hid")) iframeAllowedPermissions.push("hid *;");
    if (this.executor.checkPermissions("clipboardRead")) iframeAllowedPermissions.push("clipboard-read;");
    if (this.executor.checkPermissions("clipboardWrite")) iframeAllowedPermissions.push("clipboard-write;");
    if (this.executor.checkPermissions("bluetooth")) iframeAllowedPermissions.push("bluetooth *;");
    this.iframe.allow = iframeAllowedPermissions.join(" ");
    this.iframe.setAttribute("sandbox", "allow-scripts");

    getIframeCode({ id: this.origin, executor: this.executor, code, cspNonce }).then((code) => {
      this.executor.connector.logger?.log(`Iframe code injected`);
      this.iframe.srcdoc = code;
    });

    this.popup = new IframeWalletPopup({
      footer: this.executor.connector.footerBranding,
      iframe: this.iframe,
      onApprove: () => {},
      onReject: () => {
        this.disposed = true;
        window.removeEventListener("message", this.handler);
        this.events.emit("close", {});
        this.popup.destroy();
      },
    });

    this.popup.create();
  }

  on(event: "close", callback: () => void) {
    this.events.on(event, callback);
  }

  off(event: "close", callback: () => void) {
    this.events.off(event, callback);
  }

  show() {
    this.popup.show();
  }

  hide() {
    this.popup.hide();
  }

  postMessage(data: any) {
    if (this.disposed) return;
    const contentWindow = this.iframe.contentWindow;
    if (!contentWindow) throw new Error(`Iframe not loaded for ${data?.method ?? "unknown method"}`);
    contentWindow.postMessage({ ...data, origin: this.origin }, "*");
  }

  dispose() {
    this.disposed = true;
    window.removeEventListener("message", this.handler);
    this.popup.destroy();
  }
}

export default IframeExecutor;
