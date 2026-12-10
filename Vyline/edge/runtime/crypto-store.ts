// WebCrypto AES-256-GCM authenticated encryption at rest for LINE credentials and E2EE keys.

const VERSION_PREFIX = "v1:";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export class CryptoStore {
  #keyPromise: Promise<CryptoKey>;

  constructor(secretKeyMaterial: string) {
    if (!secretKeyMaterial || secretKeyMaterial.trim().length < 16) {
      throw new Error("ENCRYPTION_KEY secret is missing or shorter than 16 characters");
    }
    this.#keyPromise = (async () => {
      const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        textEncoder.encode(`vyline-edge-v1:${secretKeyMaterial}`),
      );
      return globalThis.crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
    })();
  }

  async encrypt(plaintext: string): Promise<string> {
    const key = await this.#keyPromise;
    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const cipherBuf = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      textEncoder.encode(plaintext),
    );
    const cipherBytes = new Uint8Array(cipherBuf);
    const combined = new Uint8Array(iv.byteLength + cipherBytes.byteLength);
    combined.set(iv, 0);
    combined.set(cipherBytes, iv.byteLength);
    return `${VERSION_PREFIX}${bytesToBase64(combined)}`;
  }

  async decrypt(sealed: string): Promise<string> {
    if (!sealed.startsWith(VERSION_PREFIX)) {
      throw new Error("Unsupported encrypted payload version");
    }
    const combined = base64ToBytes(sealed.slice(VERSION_PREFIX.length));
    if (combined.byteLength < 28) {
      throw new Error("Truncated encrypted payload");
    }
    const iv = combined.subarray(0, 12);
    const ciphertext = combined.subarray(12);
    const key = await this.#keyPromise;
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ciphertext,
    );
    return textDecoder.decode(new Uint8Array(plainBuf));
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}
