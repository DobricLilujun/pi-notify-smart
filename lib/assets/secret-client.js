// The browser side of a secret card. Served as-is at /secret-client.js and imported verbatim by
// the test suite, so what runs in the browser is exactly what the test proves.
//
// End-to-end encryption with primitives every current browser has:
//   ECDH P-256 (ephemeral key, generated here) -> HKDF-SHA256 -> AES-256-GCM.
// The password is encrypted in this page and never leaves it in clear: no plaintext is sent to the
// server, written to storage, or logged. HKDF is implemented on top of HMAC-SHA256 (universal)
// rather than relying on WebCrypto's HKDF support; it matches Node's crypto.hkdfSync byte for byte.

export const KDF_SALT_PREFIX = "pi-notify-smart-secret-v1:";
export const KDF_INFO_PREFIX = "pi-notify-smart/aes-256-gcm/";

const enc = (s) => new TextEncoder().encode(s);

function b64uFromBytes(bytes) {
  let bin = "";
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesFromB64u(s) {
  const t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(keyBytes, dataBytes) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, dataBytes));
}

export async function hkdf(ikm, salt, info, lengthBytes) {
  const prk = await hmac(salt, ikm);
  const out = new Uint8Array(lengthBytes);
  let prev = new Uint8Array(0);
  let offset = 0;
  for (let i = 1; offset < lengthBytes; i++) {
    const block = new Uint8Array(prev.length + info.length + 1);
    block.set(prev, 0);
    block.set(info, prev.length);
    block[prev.length + info.length] = i;
    prev = await hmac(prk, block);
    const take = Math.min(prev.length, lengthBytes - offset);
    out.set(prev.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

/**
 * Encrypt one answer for one request.
 * `id`, the request's `pubB64` (SPKI P-256, base64url) and the ciphertext are bound together, so a
 * captured envelope cannot be replayed onto another request or rewritten by whoever serves the page.
 */
export async function seal(plaintext, { id, pubB64 }) {
  const subtle = crypto.subtle;
  const staticPub = await subtle.importKey("spki", bytesFromB64u(pubB64), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: staticPub }, eph.privateKey, 256));
  const epk = b64uFromBytes(await subtle.exportKey("spki", eph.publicKey));

  const keyBytes = await hkdf(shared, enc(KDF_SALT_PREFIX + id), enc(`${KDF_INFO_PREFIX}${id}/${epk}`), 32);
  const key = await subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = enc(JSON.stringify(["v1", id, epk, b64uFromBytes(iv)]));
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, enc(String(plaintext))));

  return { v: 1, id, epk, iv: b64uFromBytes(iv), ct: b64uFromBytes(ct) };
}

/** How many bytes the human typed - the only thing this page may report back. */
export function typedLength(plaintext) {
  return enc(String(plaintext ?? "")).length;
}
