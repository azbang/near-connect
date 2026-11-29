import { WalletManifest, WalletPermissions } from "../types";
import { NearConnector } from "../NearConnector";
import { parseUrl } from "../helpers/url";
import { uuid4 } from "../helpers/uuid";
import { copyText } from "../helpers/clipboard";
import { isDataCloneError, toCloneableError } from "../helpers/cloneable";
import { isTelegramMiniApp, openExternalLink, openTelegramLink } from "../helpers/telegram";
import { bytesToBase64Url, isSameRegistrableDomain } from "../helpers/webauthn";

import IframeExecutor from "./iframe";

const cacheId = uuid4();

class SandboxExecutor {
  private activePanels: Record<string, Window> = {};
  readonly storageSpace: string;
  /** The `keepAlive` iframe, reused across calls (see WalletPermissions.keepAlive). */
  private keptAlive: { iframe: Promise<IframeExecutor>; resolved?: IframeExecutor } | null = null;

  constructor(readonly connector: NearConnector, readonly manifest: WalletManifest) {
    this.storageSpace = manifest.id;
  }

  checkPermissions(action: keyof WalletPermissions, params?: { url?: string; entity?: string }) {
    if (action === "walletConnect") {
      return !!this.manifest.permissions.walletConnect;
    }

    if (action === "external") {
      const external = this.manifest.permissions.external;
      if (!external || !params?.entity) return false;
      return external.includes(params.entity);
    }

    if (action === "allowsOpen") {
      const openUrl = parseUrl(params?.url || "");
      const allowsOpen = this.manifest.permissions.allowsOpen;

      if (!openUrl || !allowsOpen || !Array.isArray(allowsOpen) || allowsOpen.length === 0) return false;
      const isAllowed = allowsOpen.some((path) => {
        const url = parseUrl(path);
        if (!url) return false;

        if (openUrl.protocol !== url.protocol) return false;
        if (!!url.hostname && openUrl.hostname !== url.hostname) return false;
        if (!!url.pathname && url.pathname !== "/" && openUrl.pathname !== url.pathname) return false;
        return true;
      });

      return isAllowed;
    }

    return this.manifest.permissions[action];
  }

  assertPermissions(iframe: IframeExecutor, action: keyof WalletPermissions, event: MessageEvent) {
    if (!this.checkPermissions(action, event.data.params)) {
      iframe.postMessage({ ...event.data, status: "failed", result: "Permission denied" });
      throw new Error("Permission denied");
    }
  }

  /** Credential ids minted through the WebAuthn bridge, per wallet. The
   * `webauthn.get` path refuses assertions for anything else, so the bridge
   * never touches credentials the dApp created for its own login. Kept in the
   * wallet's storage space so the registry survives page reloads. */
  private get webauthnRegistryKey(): string {
    return `${this.storageSpace}:webauthn.created`;
  }

  private createdWebauthnCredentialIds(): Set<string> {
    try {
      const raw = localStorage.getItem(this.webauthnRegistryKey);
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  }

  private rememberWebauthnCredential(rawIdBytes: number[]) {
    const id = bytesToBase64Url(rawIdBytes);
    const ids = this.createdWebauthnCredentialIds();
    ids.add(id);
    localStorage.setItem(this.webauthnRegistryKey, JSON.stringify([...ids]));
  }

  _onMessage = async (iframe: IframeExecutor, event: MessageEvent) => {
    // A result or error that structured clone rejects must still settle the sandbox's pending call,
    // otherwise postMessage throws inside this async handler and the wallet request hangs forever.
    const success = (result: any) => {
      try {
        iframe.postMessage({ ...event.data, status: "success", result: result });
      } catch (e) {
        if (!isDataCloneError(e)) throw e;
        iframe.postMessage({ ...event.data, status: "failed", result: `Result of ${event.data.method} could not be sent to the wallet` });
      }
    };

    const failed = (error: any) => {
      try {
        iframe.postMessage({ ...event.data, status: "failed", result: error });
      } catch (e) {
        if (!isDataCloneError(e)) throw e;
        iframe.postMessage({ ...event.data, status: "failed", result: toCloneableError(error) });
      }
    };

    if (event.data.method === "ui.showIframe") {
      iframe.show();
      success(null);
      return;
    }

    if (event.data.method === "ui.hideIframe") {
      iframe.hide();
      success(null);
      return;
    }

    if (event.data.method === "webauthn.create") {
      this.assertPermissions(iframe, "webauthn", event);
      try {
        const options = event.data.params;
        // rp.id scopes the credential to a registrable domain of this page's
        // origin — the browser enforces this too, but fail closed here so a
        // wallet cannot even attempt an out-of-domain credential.
        if (options.rp?.id && !isSameRegistrableDomain(options.rp.id, location.hostname)) {
          throw new Error(`rp.id must fall within the dApp origin's domain`);
        }
        // Reconstruct ArrayBuffer fields from serialized arrays
        if (options.challenge) options.challenge = new Uint8Array(options.challenge).buffer;
        if (options.user?.id) options.user.id = new Uint8Array(options.user.id).buffer;
        if (options.excludeCredentials) {
          options.excludeCredentials = options.excludeCredentials.map((c: any) => ({
            ...c,
            id: new Uint8Array(c.id).buffer,
          }));
        }

        const credential = await navigator.credentials.create({ publicKey: options });
        if (!(credential instanceof PublicKeyCredential)) throw new Error("Invalid credential");
        const response = credential.response as AuthenticatorAttestationResponse;

        const result: any = {
          rawId: Array.from(new Uint8Array(credential.rawId)),
          clientDataJSON: Array.from(new Uint8Array(response.clientDataJSON)),
          attestationObject: Array.from(new Uint8Array(response.attestationObject)),
        };

        if (typeof response.getPublicKey === "function") {
          const spki = response.getPublicKey();
          result.publicKey = spki ? Array.from(new Uint8Array(spki)) : null;
        }

        // Register the minted credential so webauthn.get can assert it later.
        this.rememberWebauthnCredential(result.rawId);

        success(result);
      } catch (e) {
        failed(e instanceof Error ? e.message : String(e));
      }
      return;
    }

    if (event.data.method === "webauthn.get") {
      this.assertPermissions(iframe, "webauthn", event);
      try {
        const options = event.data.params;
        if (options.challenge) options.challenge = new Uint8Array(options.challenge).buffer;
        if (options.allowCredentials) {
          options.allowCredentials = options.allowCredentials.map((c: any) => ({
            ...c,
            id: new Uint8Array(c.id).buffer,
          }));
        }
        // The bridge only asserts credentials it minted itself. An empty
        // allowCredentials would let the authenticator pick any passkey for
        // this origin — including the dApp's own login passkeys — so it is
        // refused outright.
        if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
          throw new Error("allowCredentials must list credential ids created through this wallet's webauthn bridge");
        }
        const created = this.createdWebauthnCredentialIds();
        for (const c of options.allowCredentials) {
          if (!created.has(bytesToBase64Url(new Uint8Array(c.id)))) {
            throw new Error("refusing to assert a credential this wallet's webauthn bridge did not create");
          }
        }
        if (options.rpId && !isSameRegistrableDomain(options.rpId, location.hostname)) {
          throw new Error(`rpId must fall within the dApp origin's domain`);
        }

        const credential = await navigator.credentials.get({ publicKey: options });
        if (!(credential instanceof PublicKeyCredential)) throw new Error("Invalid credential");
        const response = credential.response as AuthenticatorAssertionResponse;

        success({
          rawId: Array.from(new Uint8Array(credential.rawId)),
          signature: Array.from(new Uint8Array(response.signature)),
          authenticatorData: Array.from(new Uint8Array(response.authenticatorData)),
          clientDataJSON: Array.from(new Uint8Array(response.clientDataJSON)),
        });
      } catch (e) {
        failed(e instanceof Error ? e.message : String(e));
      }
      return;
    }

    if (event.data.method === "storage.set") {
      this.assertPermissions(iframe, "storage", event);
      localStorage.setItem(`${this.storageSpace}:${event.data.params.key}`, event.data.params.value);
      success(null);
      return;
    }

    if (event.data.method === "storage.get") {
      this.assertPermissions(iframe, "storage", event);
      const value = localStorage.getItem(`${this.storageSpace}:${event.data.params.key}`);
      success(value);
      return;
    }

    if (event.data.method === "storage.keys") {
      this.assertPermissions(iframe, "storage", event);
      const keys = Object.keys(localStorage).filter((key) => key.startsWith(`${this.storageSpace}:`));
      success(keys);
      return;
    }

    if (event.data.method === "storage.remove") {
      this.assertPermissions(iframe, "storage", event);
      localStorage.removeItem(`${this.storageSpace}:${event.data.params.key}`);
      success(null);
      return;
    }

    if (event.data.method === "panel.focus") {
      const panel = this.activePanels[event.data.params.windowId];
      if (panel) panel.focus();
      success(null);
      return;
    }

    if (event.data.method === "panel.postMessage") {
      const panel = this.activePanels[event.data.params.windowId];
      if (panel) panel.postMessage(event.data.params.data, "*");
      success(null);
      return;
    }

    if (event.data.method === "panel.close") {
      const panel = this.activePanels[event.data.params.windowId];
      if (panel) panel.close();

      delete this.activePanels[event.data.params.windowId];
      success(null);
      return;
    }

    if (event.data.method === "walletConnect.connect") {
      this.assertPermissions(iframe, "walletConnect", event);
      try {
        if (!this.connector.walletConnect) throw new Error("WalletConnect is not configured");
        const client = await this.connector.walletConnect;
        const result = await client.connect(event.data.params);
        result.approval();
        success({ uri: result.uri });
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "walletConnect.getProjectId") {
      if (!this.connector.walletConnect) throw new Error("WalletConnect is not configured");
      this.assertPermissions(iframe, "walletConnect", event);
      const client = await this.connector.walletConnect;
      success(client.core.projectId);
      return;
    }

    if (event.data.method === "walletConnect.disconnect") {
      this.assertPermissions(iframe, "walletConnect", event);
      try {
        if (!this.connector.walletConnect) throw new Error("WalletConnect is not configured");
        const client = await this.connector.walletConnect;
        const result = await client.disconnect(event.data.params);
        success(result);
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "walletConnect.getSession") {
      this.assertPermissions(iframe, "walletConnect", event);
      try {
        if (!this.connector.walletConnect) throw new Error("WalletConnect is not configured");
        const client = await this.connector.walletConnect;
        const key = client.session.keys[client.session.keys.length - 1];
        const session = key ? client.session.get(key) : null;
        success(session ? { topic: session.topic, namespaces: session.namespaces } : null);
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "walletConnect.request") {
      this.assertPermissions(iframe, "walletConnect", event);
      try {
        if (!this.connector.walletConnect) throw new Error("WalletConnect is not configured");
        const client = await this.connector.walletConnect;
        const result = await client.request(event.data.params);
        success(result);
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "clipboard.writeText") {
      this.assertPermissions(iframe, "clipboardWrite", event);
      try {
        await copyText(event.data.params.text);
        success(null);
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "external") {
      this.assertPermissions(iframe, "external", event);
      try {
        const { entity, key, args } = event.data.params;
        const obj = entity.split(".").reduce((acc: any, key: string) => acc[key], window);

        // TODO: remove hack after Nightly fixes.
        // Their method wait near.Transaction and call encode() to get bytes.
        // External API should not require non-serializable data, this is unsafe from an isolation point of view.
        if (entity === "nightly.near" && key === "signTransaction") {
          args[0].encode = () => args[0];
        }

        const result = typeof obj[key] === "function" ? await obj[key](...(args || [])) : obj[key];
        success(result);
      } catch (e) {
        failed(e);
      }
      return;
    }

    if (event.data.method === "open") {
      this.assertPermissions(iframe, "allowsOpen", event);

      // Telegram Mini App blocks window.open, links go through Telegram (no panel to track)
      const tgUrl = parseUrl(event.data.params.url);
      if (tgUrl && tgUrl.protocol === "https:" && isTelegramMiniApp()) {
        if (tgUrl.hostname === "t.me") openTelegramLink(tgUrl);
        else openExternalLink(tgUrl);
        success(null);
        return;
      }

      const panel = window.open(event.data.params.url, "_blank", event.data.params.features);
      const panelId = panel ? uuid4() : null;

      const handler = (ev: MessageEvent) => {
        const url = parseUrl(event.data.params.url);
        if (url && url.origin === ev.origin) {
          iframe.postMessage(ev.data);
        }
      };

      success(panelId);
      window.addEventListener("message", handler);

      if (panel && panelId) {
        this.activePanels[panelId] = panel;
        const interval = setInterval(() => {
          if (!panel?.closed) return;

          window.removeEventListener("message", handler);
          const args = { method: "proxy-window:closed", windowId: panelId };
          delete this.activePanels[panelId];
          clearInterval(interval);

          try {
            iframe.postMessage(args);
          } catch {}
        }, 500);
      }

      return;
    }

    if (event.data.method === "open.nativeApp") {
      this.assertPermissions(iframe, "allowsOpen", event);

      const url = parseUrl(event.data.params.url);
      const invalid = ["https", "http", "javascript:", "file:", "data:", "blob:", "about:"];
      if (!url || invalid.includes(url.protocol)) {
        failed("Invalid URL");
        throw new Error("[open.nativeApp] Invalid URL");
      }

      const linkIframe = document.createElement("iframe");
      linkIframe.src = event.data.params.url;
      linkIframe.style.display = "none";
      document.body.appendChild(linkIframe);
      iframe.postMessage({ ...event.data, status: "success", result: null });
      return;
    }
  };

  private actualCode: string | null = null;
  async checkNewVersion(executor: SandboxExecutor, currentVersion: string | null) {
    if (this.actualCode) {
      this.connector.logger?.log(`New version of code already checked`);
      return this.actualCode;
    }

    let url = parseUrl(executor.manifest.executor);
    if (!url) url = parseUrl(location.origin + executor.manifest.executor); // relative url
    if (!url) throw new Error("Invalid executor URL");

    url.searchParams.set("nonce", cacheId);
    const newVersion = await fetch(url.toString()).then((res) => {
      // An error page (raw.githubusercontent 429/5xx) must not be cached and run as the executor
      if (!res.ok) throw new Error(`Failed to load executor: ${res.status}`);
      return res.text();
    });
    this.connector.logger?.log(`New version of code fetched`);
    this.actualCode = newVersion;

    if (newVersion === currentVersion) {
      this.connector.logger?.log(`New version of code is the same as the current version`);
      return this.actualCode;
    }

    // The cache is optional: IndexedDB fails on iOS Safari ("Connection to Indexed Database server lost", private mode),
    // and a failed write must not keep the wallet from opening
    await this.connector.db
      .setItem(`${this.manifest.id}:${this.manifest.version}`, newVersion)
      .then(() => this.connector.logger?.log(`New version of code saved to cache`))
      .catch((e) => this.connector.logger?.log(`Failed to cache new version of code`, e));

    return newVersion;
  }

  async loadCode(): Promise<string> {
    const cachedCode = await this.connector.db.getItem<string>(`${this.manifest.id}:${this.manifest.version}`).catch(() => null);
    this.connector.logger?.log(`Code loaded from cache`, cachedCode !== null);

    const task = this.checkNewVersion(this, cachedCode as string | null);
    if (cachedCode) return cachedCode;
    return await task;
  }

  private async createIframe(): Promise<IframeExecutor> {
    const code = await this.loadCode();
    this.connector.logger?.log(`Code loaded, preparing`);

    const iframe = new IframeExecutor(this, code, this._onMessage, this.connector.cspNonce);
    this.connector.logger?.log(`Code loaded, iframe initialized`);

    await iframe.readyPromise;
    this.connector.logger?.log(`Iframe ready`);
    return iframe;
  }

  /** A fresh iframe per call, or the kept-alive one for `keepAlive` wallets. */
  private acquireIframe(): Promise<IframeExecutor> {
    if (!this.manifest.permissions.keepAlive) return this.createIframe();
    if (this.keptAlive) return this.keptAlive.iframe;

    const kept: { iframe: Promise<IframeExecutor>; resolved?: IframeExecutor } = { iframe: this.createIframe() };
    this.keptAlive = kept;
    kept.iframe.then(
      (iframe) => {
        kept.resolved = iframe;
        // Closing the wallet modal ends it; the next call starts fresh.
        iframe.on("close", () => {
          if (this.keptAlive === kept) this.keptAlive = null;
        });
      },
      () => {
        if (this.keptAlive === kept) this.keptAlive = null;
      },
    );
    return kept.iframe;
  }

  private releaseIframe(iframe: IframeExecutor, method: string) {
    const kept = this.keptAlive?.resolved === iframe;
    if (kept && method !== "wallet:signOut") {
      iframe.hide();
      return;
    }
    if (kept) this.keptAlive = null;
    iframe.dispose();
  }

  async call<T>(method: string, params: any): Promise<T> {
    this.connector.logger?.log(`Add to queue`, method, params);

    // return this.queue.enqueue(async () => {
    this.connector.logger?.log(`Calling method`, method, params);

    const iframe = await this.acquireIframe();

    const id = uuid4();
    return new Promise<T>((resolve, reject) => {
      const onClose = () => reject(new Error("Wallet closed"));
      try {
        const handler = (event: MessageEvent) => {
          if (event.data.id !== id || event.data.origin !== iframe.origin) return;

          iframe.off("close", onClose);
          this.releaseIframe(iframe, method);
          window.removeEventListener("message", handler);
          this.connector.logger?.log("postMessage", { result: event.data, request: { method, params } });

          if (event.data.status === "failed") reject(event.data.result);
          else resolve(event.data.result);
        };

        window.addEventListener("message", handler);
        iframe.postMessage({ method, params, id });
        iframe.on("close", onClose);
      } catch (e) {
        this.connector.logger?.log(`Iframe error`, e);
        reject(e);
      }
    });
    // });
  }

  async getAllStorage() {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(`${this.storageSpace}:`));
    const storage: Record<string, any> = {};

    for (const key of keys) {
      storage[key.replace(`${this.storageSpace}:`, "")] = localStorage.getItem(key);
    }

    return storage;
  }

  async clearStorage() {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(`${this.storageSpace}:`));
    for (const key of keys) {
      localStorage.removeItem(key);
    }
  }
}

export default SandboxExecutor;
