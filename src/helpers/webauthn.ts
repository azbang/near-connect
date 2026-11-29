/**
 * Trust-model helpers for the sandbox WebAuthn bridge. Credentials are always
 * created and asserted on the dApp's origin (the bridge calls
 * `navigator.credentials` on the host page), so they belong to the dApp's
 * rpId. The bridge therefore only handles credentials it minted itself and
 * refuses anything scoped outside the dApp origin — a wallet cannot request
 * assertions for credentials the dApp uses for its own login.
 */

/** True when `rpId` equals `hostname` or is a dot-boundary suffix of it — the
 * same effective-domain rule the browser applies to `rp.id`. */
export function isSameRegistrableDomain(rpId: string, hostname: string): boolean {
  const id = rpId.trim().toLowerCase();
  const host = hostname.toLowerCase();
  if (!id) return false;
  return host === id || host.endsWith(`.${id}`);
}

/** Stable URL-safe encoding for credential ids (rawId bytes) kept in the
 * wallet's storage-space registry. */
export function bytesToBase64Url(bytes: ArrayLike<number>): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
