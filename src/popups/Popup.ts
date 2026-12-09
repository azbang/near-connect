import { css } from "./styles";
import { html } from "../helpers/html";

const ID = `n${Math.random().toString(36).substring(2, 15)}`;

if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = css(`.${ID}`);
  document.head.append(style);
}

export class Popup<T extends Record<string, any>> {
  isClosed = false;
  root = document.createElement("div");
  state: T = {} as T;

  constructor(readonly delegate: { onReject: () => void }) {}

  get dom() {
    return html``;
  }

  disposables: (() => void)[] = [];
  addListener(querySelector: string | Element, event: string, callback: (e: Event) => void) {
    const element = typeof querySelector === "string" ? this.root.querySelector(querySelector)! : querySelector;
    if (!element) return;
    element.addEventListener(event, callback);
    this.disposables.push(() => element.removeEventListener(event, callback));
  }

  handlers() {
    this.disposables.forEach((dispose) => dispose());
    this.disposables = [];

    const modalContainer = this.root.querySelector(".modal-container")! as HTMLElement;
    const modalContent = this.root.querySelector(".modal-content")! as HTMLElement;
    modalContent.onclick = (e) => e.stopPropagation();
    modalContainer.onclick = () => {
      this.delegate.onReject();
      this.destroy();
    };

    // Escape closes the popup with the same semantics as clicking the
    // backdrop. Document-level, so it works regardless of focus.
    const onKeydown = (e: Event) => {
      if ((e as KeyboardEvent).key !== "Escape") return;
      this.delegate.onReject();
      this.destroy();
    };
    document.addEventListener("keydown", onKeydown);
    this.disposables.push(() => document.removeEventListener("keydown", onKeydown));

    // An icon that fails to load is replaced by the first letter of its name instead of the browser's broken image
    this.root.querySelectorAll("img").forEach((img) => this.addListener(img, "error", () => img.replaceWith(this.letterIcon(img.alt))));
  }

  private letterIcon(name: string) {
    const icon = document.createElement("span");
    icon.className = "icon-fallback";
    icon.textContent = (Array.from(name.trim())[0] ?? "").toUpperCase();
    return icon;
  }

  update(state: Partial<T>) {
    this.state = { ...this.state, ...state } as T;
    this.root.innerHTML = this.dom.html;
    this.handlers();
  }

  create({ show = true }: { show?: boolean }) {
    this.root.className = `${ID} hot-connector-popup`;
    this.root.style.display = "none";
    this.root.innerHTML = this.dom.html;
    document.body.append(this.root);
    this.handlers();

    const modalContainer = this.root.querySelector(".modal-container")! as HTMLElement;
    const modalContent = this.root.querySelector(".modal-content")! as HTMLElement;
    modalContent.style.transform = "translateY(50px)";
    modalContainer.style.opacity = "0";

    if (show) {
      setTimeout(() => this.show(), 10);
    }
  }

  show() {
    const modalContainer = this.root.querySelector(".modal-container")! as HTMLElement;
    const modalContent = this.root.querySelector(".modal-content")! as HTMLElement;

    modalContent.style.transform = "translateY(50px)";
    modalContainer.style.opacity = "0";
    this.root.style.display = "block";

    setTimeout(() => {
      modalContent.style.transform = "translateY(0)";
      modalContainer.style.opacity = "1";
    }, 100);
  }

  hide() {
    const modalContainer = this.root.querySelector(".modal-container")! as HTMLElement;
    const modalContent = this.root.querySelector(".modal-content")! as HTMLElement;
    modalContent.style.transform = "translateY(50px)";
    modalContainer.style.opacity = "0";

    setTimeout(() => {
      this.root.style.display = "none";
    }, 200);
  }

  destroy() {
    if (this.isClosed) return;
    this.isClosed = true;
    // Element listeners die with root.remove(), but document-level ones
    // (Escape) must be disposed explicitly or they leak per popup open.
    this.disposables.forEach((dispose) => dispose());
    this.disposables = [];
    this.hide();
    setTimeout(() => {
      this.root.remove();
    }, 200);
  }
}
