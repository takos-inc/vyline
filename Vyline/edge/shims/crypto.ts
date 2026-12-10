// Pure-JS / WebCrypto replacement for node:crypto used by @vyline/protocol on Edge 1.0 Workers.
// Zero node:* or bun:* imports.

import { cbc, ctr, ecb, gcm } from "../../packages/protocol/node_modules/@noble/ciphers/aes.js";
import { hkdf as nobleHkdf } from "../../packages/protocol/node_modules/@noble/hashes/hkdf.js";
import { hmac as nobleHmac } from "../../packages/protocol/node_modules/@noble/hashes/hmac.js";
import { md5, sha1 } from "../../packages/protocol/node_modules/@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "../../packages/protocol/node_modules/@noble/hashes/sha2.js";
import { Buffer } from "./buffer.js";

type BinaryInput = string | ArrayBufferView | ArrayBuffer;
type HashAlgo = "sha256" | "sha512" | "sha384" | "sha1" | "md5";

export const constants = {
  RSA_PKCS1_PADDING: 1,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_PKCS1_PSS_PADDING: 6,
} as const;

function toU8(input: BinaryInput, encoding?: BufferEncoding): Uint8Array {
  if (typeof input === "string") {
    const buf = Buffer.from(input, encoding ?? "utf8");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Unsupported binary input");
}

function concatU8(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function getHashFn(algorithm: string) {
  switch (algorithm.toLowerCase().replace(/-/g, "")) {
    case "sha256":
      return sha256;
    case "sha512":
      return sha512;
    case "sha384":
      return sha384;
    case "sha1":
      return sha1;
    case "md5":
      return md5;
    default:
      throw new Error(`Unsupported hash algorithm: ${algorithm}`);
  }
}

export function randomBytes(size: number): Buffer {
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError(`Invalid randomBytes size: ${size}`);
  }
  const out = Buffer.alloc(size);
  // WebCrypto getRandomValues allows max 65536 bytes per call.
  const MAX_CHUNK = 65536;
  for (let offset = 0; offset < size; offset += MAX_CHUNK) {
    const slice = new Uint8Array(out.buffer, out.byteOffset + offset, Math.min(MAX_CHUNK, size - offset));
    globalThis.crypto.getRandomValues(slice);
  }
  return out;
}

export function randomInt(min: number, max?: number): number {
  let lo: number;
  let hi: number;
  if (max === undefined) {
    lo = 0;
    hi = min;
  } else {
    lo = min;
    hi = max;
  }
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi <= lo) {
    throw new RangeError(`Invalid randomInt range: [${lo}, ${hi})`);
  }
  const range = hi - lo;
  if (range > 0xffff_ffff) {
    throw new RangeError("randomInt range exceeds 32-bit unsigned span");
  }
  const maxValid = Math.floor(0x1_0000_0000 / range) * range;
  const u32 = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(u32);
    if (u32[0]! < maxValid) {
      return lo + (u32[0]! % range);
    }
  }
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}

export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  if (ua.byteLength !== ub.byteLength) {
    throw new RangeError("Input buffers must have the same byte length");
  }
  let diff = 0;
  for (let i = 0; i < ua.byteLength; i++) {
    diff |= ua[i]! ^ ub[i]!;
  }
  return diff === 0;
}

class EdgeHash {
  #hasher: ReturnType<typeof sha256.create>;
  #finalized = false;

  constructor(algorithm: string) {
    this.#hasher = getHashFn(algorithm).create();
  }

  update(data: BinaryInput, inputEncoding?: BufferEncoding): this {
    if (this.#finalized) throw new Error("Digest already called");
    this.#hasher.update(toU8(data, inputEncoding));
    return this;
  }

  digest(): Buffer;
  digest(encoding: BufferEncoding): string;
  digest(encoding?: BufferEncoding): Buffer | string {
    if (this.#finalized) throw new Error("Digest already called");
    this.#finalized = true;
    const raw = Buffer.from(this.#hasher.digest());
    return encoding ? raw.toString(encoding) : raw;
  }
}

export function createHash(algorithm: HashAlgo | string): EdgeHash {
  return new EdgeHash(algorithm);
}

class EdgeHmac {
  #hmac: ReturnType<typeof nobleHmac.create>;
  #finalized = false;

  constructor(algorithm: string, key: BinaryInput) {
    this.#hmac = nobleHmac.create(getHashFn(algorithm), toU8(key));
  }

  update(data: BinaryInput, inputEncoding?: BufferEncoding): this {
    if (this.#finalized) throw new Error("Digest already called");
    this.#hmac.update(toU8(data, inputEncoding));
    return this;
  }

  digest(): Buffer;
  digest(encoding: BufferEncoding): string;
  digest(encoding?: BufferEncoding): Buffer | string {
    if (this.#finalized) throw new Error("Digest already called");
    this.#finalized = true;
    const raw = Buffer.from(this.#hmac.digest());
    return encoding ? raw.toString(encoding) : raw;
  }
}

export function createHmac(algorithm: HashAlgo | string, key: BinaryInput): EdgeHmac {
  return new EdgeHmac(algorithm, key);
}

export function hkdfSync(
  digest: string,
  ikm: BinaryInput,
  salt: BinaryInput,
  info: BinaryInput,
  keylen: number,
): ArrayBuffer {
  const hashFn = getHashFn(digest);
  const derived = nobleHkdf(hashFn, toU8(ikm), toU8(salt), toU8(info), keylen);
  return derived.buffer.slice(derived.byteOffset, derived.byteOffset + derived.byteLength);
}

export function hkdf(
  digest: string,
  ikm: BinaryInput,
  salt: BinaryInput,
  info: BinaryInput,
  keylen: number,
  callback: (err: Error | null, derivedKey: ArrayBuffer) => void,
): void {
  try {
    const derived = hkdfSync(digest, ikm, salt, info, keylen);
    queueMicrotask(() => callback(null, derived));
  } catch (err) {
    queueMicrotask(() => callback(err instanceof Error ? err : new Error(String(err)), new ArrayBuffer(0)));
  }
}

// Streaming 128-bit big-endian AES-CTR engine matching OpenSSL / Node.js createCipheriv("aes-*-ctr")
function incrementCounterBE(counter: Uint8Array): void {
  for (let i = 15; i >= 0; i--) {
    const next = (counter[i]! + 1) & 0xff;
    counter[i] = next;
    if (next !== 0) break;
  }
}

class AesCtrStream {
  #key: Uint8Array;
  #counter: Uint8Array;
  #keystream = new Uint8Array(16);
  #keystreamPos = 16;

  constructor(key: Uint8Array, iv: Uint8Array) {
    if (iv.byteLength !== 16) {
      throw new RangeError(`AES-CTR IV must be 16 bytes, got ${iv.byteLength}`);
    }
    this.#key = new Uint8Array(key);
    this.#counter = new Uint8Array(iv);
  }

  process(input: Uint8Array): Uint8Array {
    const out = new Uint8Array(input.byteLength);
    let offset = 0;

    // Drain any leftover bytes in the current keystream block first
    if (this.#keystreamPos < 16) {
      const avail = Math.min(16 - this.#keystreamPos, input.byteLength);
      for (let i = 0; i < avail; i++) {
        out[i] = input[i]! ^ this.#keystream[this.#keystreamPos + i]!;
      }
      this.#keystreamPos += avail;
      offset += avail;
    }

    // Fast path for full 16-byte blocks via @noble/ciphers ctr
    const remaining = input.byteLength - offset;
    const fullBlockBytes = remaining - (remaining % 16);
    if (fullBlockBytes > 0) {
      const blockSlice = input.subarray(offset, offset + fullBlockBytes);
      const encrypted = ctr(this.#key, this.#counter).encrypt(blockSlice);
      out.set(encrypted, offset);
      const blockCount = fullBlockBytes / 16;
      for (let b = 0; b < blockCount; b++) {
        incrementCounterBE(this.#counter);
      }
      offset += fullBlockBytes;
    }

    // Partial tail block: generate one keystream block by encrypting 16 zero bytes with AES-ECB
    if (offset < input.byteLength) {
      const zeroBlock = new Uint8Array(16);
      this.#keystream = ecb(this.#key, { disablePadding: true }).encrypt(this.#counter);
      incrementCounterBE(this.#counter);
      this.#keystreamPos = 0;
      const tailLen = input.byteLength - offset;
      for (let i = 0; i < tailLen; i++) {
        out[offset + i] = input[offset + i]! ^ this.#keystream[i]!;
      }
      this.#keystreamPos = tailLen;
      void zeroBlock;
    }

    return out;
  }
}

type AesMode = "cbc" | "ecb" | "gcm" | "ctr";

function parseAesAlgorithm(algorithm: string): { keyBytes: number; mode: AesMode } {
  const m = /^aes-(128|192|256)-(cbc|ecb|gcm|ctr)$/i.exec(algorithm.trim());
  if (!m) {
    throw new Error(`Unsupported cipher algorithm: ${algorithm}`);
  }
  return {
    keyBytes: Number(m[1]) / 8,
    mode: m[2]!.toLowerCase() as AesMode,
  };
}

class EdgeCipher {
  #direction: "encrypt" | "decrypt";
  #mode: AesMode;
  #key: Uint8Array;
  #iv: Uint8Array;
  #autoPadding = true;
  #aad?: Uint8Array;
  #authTag?: Uint8Array;
  #computedTag?: Buffer;
  #chunks: Uint8Array[] = [];
  #ctrStream?: AesCtrStream;
  #finalized = false;

  constructor(
    direction: "encrypt" | "decrypt",
    algorithm: string,
    key: BinaryInput,
    iv: BinaryInput | null,
  ) {
    const { keyBytes, mode } = parseAesAlgorithm(algorithm);
    const keyU8 = toU8(key);
    if (keyU8.byteLength !== keyBytes) {
      throw new RangeError(`Invalid key length for ${algorithm}: expected ${keyBytes}, got ${keyU8.byteLength}`);
    }
    this.#direction = direction;
    this.#mode = mode;
    this.#key = new Uint8Array(keyU8);
    this.#iv = iv === null ? new Uint8Array(0) : new Uint8Array(toU8(iv));
    if (mode === "ctr") {
      this.#ctrStream = new AesCtrStream(this.#key, this.#iv);
    }
  }

  setAutoPadding(autoPadding = true): this {
    this.#autoPadding = Boolean(autoPadding);
    return this;
  }

  setAAD(buffer: BinaryInput): this {
    this.#aad = new Uint8Array(toU8(buffer));
    return this;
  }

  setAuthTag(buffer: BinaryInput): this {
    const tag = new Uint8Array(toU8(buffer));
    if (this.#mode === "gcm" && tag.byteLength !== 16) {
      throw new RangeError(`Invalid AES-GCM auth tag length: expected 16, got ${tag.byteLength}`);
    }
    this.#authTag = tag;
    return this;
  }

  getAuthTag(): Buffer {
    if (this.#direction !== "encrypt" || this.#mode !== "gcm" || !this.#computedTag) {
      throw new Error("Auth tag is only available after finalizing AES-GCM encryption");
    }
    return this.#computedTag;
  }

  update(data: BinaryInput, inputEncoding?: BufferEncoding, outputEncoding?: BufferEncoding): Buffer | string {
    if (this.#finalized) throw new Error("Cipher already finalized");
    const u8 = toU8(data, inputEncoding);
    if (this.#mode === "ctr") {
      const processed = Buffer.from(this.#ctrStream!.process(u8));
      return outputEncoding ? processed.toString(outputEncoding) : processed;
    }
    if (u8.byteLength > 0) {
      this.#chunks.push(new Uint8Array(u8));
    }
    const empty = Buffer.alloc(0);
    return outputEncoding ? empty.toString(outputEncoding) : empty;
  }

  final(): Buffer;
  final(outputEncoding: BufferEncoding): string;
  final(outputEncoding?: BufferEncoding): Buffer | string {
    if (this.#finalized) throw new Error("Cipher already finalized");
    this.#finalized = true;

    if (this.#mode === "ctr") {
      const empty = Buffer.alloc(0);
      return outputEncoding ? empty.toString(outputEncoding) : empty;
    }

    const input = concatU8(this.#chunks);
    let result: Uint8Array;

    if (this.#mode === "cbc") {
      const cipher = cbc(this.#key, this.#iv, { disablePadding: !this.#autoPadding });
      result = this.#direction === "encrypt" ? cipher.encrypt(input) : cipher.decrypt(input);
    } else if (this.#mode === "ecb") {
      const cipher = ecb(this.#key, { disablePadding: !this.#autoPadding });
      result = this.#direction === "encrypt" ? cipher.encrypt(input) : cipher.decrypt(input);
    } else {
      // AES-GCM
      const cipher = gcm(this.#key, this.#iv, this.#aad);
      if (this.#direction === "encrypt") {
        const sealed = cipher.encrypt(input);
        const tagLen = 16;
        result = sealed.subarray(0, sealed.byteLength - tagLen);
        this.#computedTag = Buffer.from(sealed.subarray(sealed.byteLength - tagLen));
      } else {
        if (!this.#authTag) {
          throw new Error("AES-GCM auth tag must be set before decryption");
        }
        const combined = concatU8([input, this.#authTag]);
        result = cipher.decrypt(combined);
      }
    }

    const out = Buffer.from(result);
    return outputEncoding ? out.toString(outputEncoding) : out;
  }
}

export function createCipheriv(
  algorithm: string,
  key: BinaryInput,
  iv: BinaryInput | null,
): EdgeCipher {
  return new EdgeCipher("encrypt", algorithm, key, iv);
}

export function createDecipheriv(
  algorithm: string,
  key: BinaryInput,
  iv: BinaryInput | null,
): EdgeCipher {
  return new EdgeCipher("decrypt", algorithm, key, iv);
}

// ─── Pure-JS RSA Public Key Encryption (SPKI / PKCS#1 PEM, OAEP & PKCS#1 v1.5) ──

function readDerElement(buf: Uint8Array, offset: number): {
  tag: number;
  content: Uint8Array;
  nextOffset: number;
} {
  if (offset >= buf.byteLength) throw new Error("Unexpected end of DER input");
  const tag = buf[offset++]!;
  if (offset >= buf.byteLength) throw new Error("Unexpected end of DER length");
  let length = buf[offset++]!;
  if ((length & 0x80) !== 0) {
    const numBytes = length & 0x7f;
    if (numBytes === 0 || numBytes > 3 || offset + numBytes > buf.byteLength) {
      throw new Error("Unsupported DER length encoding");
    }
    length = 0;
    for (let i = 0; i < numBytes; i++) {
      length = length * 256 + buf[offset++]!;
    }
  }
  if (offset + length > buf.byteLength) {
    throw new Error("DER element exceeds input buffer");
  }
  return {
    tag,
    content: buf.subarray(offset, offset + length),
    nextOffset: offset + length,
  };
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 0; i < bytes.byteLength; i++) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

function bigIntToFixedBytes(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let cur = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod === 1n) return 0n;
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function parseRsaPublicKeyPem(pem: string): { n: bigint; e: bigint; keyByteLength: number } {
  const isPkcs1 = pem.includes("BEGIN RSA PUBLIC KEY");
  const base64 = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  const der = toU8(Buffer.from(base64, "base64"));

  let rsaSeq: Uint8Array;
  if (isPkcs1) {
    const outer = readDerElement(der, 0);
    if (outer.tag !== 0x30) throw new Error("Invalid PKCS#1 RSA public key");
    rsaSeq = outer.content;
  } else {
    // SubjectPublicKeyInfo ::= SEQUENCE { algorithm AlgorithmIdentifier, subjectPublicKey BIT STRING }
    const spki = readDerElement(der, 0);
    if (spki.tag !== 0x30) throw new Error("Invalid SPKI public key");
    const algId = readDerElement(spki.content, 0);
    const bitString = readDerElement(spki.content, algId.nextOffset);
    if (bitString.tag !== 0x03 || bitString.content.byteLength < 2 || bitString.content[0] !== 0) {
      throw new Error("Invalid SPKI subjectPublicKey BIT STRING");
    }
    const inner = readDerElement(bitString.content.subarray(1), 0);
    if (inner.tag !== 0x30) throw new Error("Invalid RSAPublicKey inside SPKI");
    rsaSeq = inner.content;
  }

  const nElem = readDerElement(rsaSeq, 0);
  const eElem = readDerElement(rsaSeq, nElem.nextOffset);
  if (nElem.tag !== 0x02 || eElem.tag !== 0x02) {
    throw new Error("Invalid RSAPublicKey modulus/exponent");
  }
  let nBytes = nElem.content;
  while (nBytes.byteLength > 1 && nBytes[0] === 0) {
    nBytes = nBytes.subarray(1);
  }
  const n = bytesToBigInt(nBytes);
  const e = bytesToBigInt(eElem.content);
  return { n, e, keyByteLength: nBytes.byteLength };
}

function mgf1(seed: Uint8Array, maskLen: number, hashFn: typeof sha1): Uint8Array {
  const out = new Uint8Array(maskLen);
  const counter = new Uint8Array(4);
  let offset = 0;
  let c = 0;
  while (offset < maskLen) {
    counter[0] = (c >>> 24) & 0xff;
    counter[1] = (c >>> 16) & 0xff;
    counter[2] = (c >>> 8) & 0xff;
    counter[3] = c & 0xff;
    const digest = hashFn(concatU8([seed, counter]));
    const take = Math.min(digest.byteLength, maskLen - offset);
    out.set(digest.subarray(0, take), offset);
    offset += take;
    c++;
  }
  return out;
}

function xorInPlace(target: Uint8Array, mask: Uint8Array): void {
  for (let i = 0; i < target.byteLength; i++) {
    target[i] = target[i]! ^ mask[i]!;
  }
}

export interface RsaPublicEncryptOptions {
  key: string | Uint8Array | Buffer;
  padding?: number;
  oaepHash?: string;
  oaepLabel?: BinaryInput;
}

export function publicEncrypt(
  keyOrOptions: string | Uint8Array | Buffer | RsaPublicEncryptOptions,
  buffer: BinaryInput,
): Buffer {
  let pem: string;
  let padding: number = constants.RSA_PKCS1_OAEP_PADDING;
  let oaepHash = "sha1";
  let oaepLabel = new Uint8Array(0);

  if (typeof keyOrOptions === "string" || keyOrOptions instanceof Uint8Array) {
    pem = typeof keyOrOptions === "string" ? keyOrOptions : Buffer.from(keyOrOptions).toString("utf8");
  } else {
    pem =
      typeof keyOrOptions.key === "string"
        ? keyOrOptions.key
        : Buffer.from(keyOrOptions.key).toString("utf8");
    if (keyOrOptions.padding !== undefined) padding = keyOrOptions.padding;
    if (keyOrOptions.oaepHash !== undefined) oaepHash = keyOrOptions.oaepHash;
    if (keyOrOptions.oaepLabel !== undefined) oaepLabel = toU8(keyOrOptions.oaepLabel);
  }

  const { n, e, keyByteLength: k } = parseRsaPublicKeyPem(pem);
  const message = toU8(buffer);
  let em: Uint8Array;

  if (padding === constants.RSA_PKCS1_OAEP_PADDING) {
    const hashFn = getHashFn(oaepHash);
    const lHash = hashFn(oaepLabel);
    const hLen = lHash.byteLength;
    if (message.byteLength > k - 2 * hLen - 2) {
      throw new RangeError("RSA-OAEP message too long for key size");
    }
    const dbLen = k - hLen - 1;
    const db = new Uint8Array(dbLen);
    db.set(lHash, 0);
    db[dbLen - message.byteLength - 1] = 0x01;
    db.set(message, dbLen - message.byteLength);

    const seed = new Uint8Array(randomBytes(hLen));
    const dbMask = mgf1(seed, dbLen, hashFn);
    xorInPlace(db, dbMask);
    const seedMask = mgf1(db, hLen, hashFn);
    xorInPlace(seed, seedMask);

    em = new Uint8Array(k);
    em[0] = 0x00;
    em.set(seed, 1);
    em.set(db, 1 + hLen);
  } else if (padding === constants.RSA_PKCS1_PADDING) {
    if (message.byteLength > k - 11) {
      throw new RangeError("RSA-PKCS1 message too long for key size");
    }
    const psLen = k - message.byteLength - 3;
    const ps = new Uint8Array(psLen);
    // Non-zero random padding bytes
    let filled = 0;
    while (filled < psLen) {
      const rand = randomBytes(psLen - filled + 16);
      for (let i = 0; i < rand.length && filled < psLen; i++) {
        if (rand[i] !== 0) {
          ps[filled++] = rand[i]!;
        }
      }
    }
    em = new Uint8Array(k);
    em[0] = 0x00;
    em[1] = 0x02;
    em.set(ps, 2);
    em[2 + psLen] = 0x00;
    em.set(message, 3 + psLen);
  } else if (padding === constants.RSA_NO_PADDING) {
    if (message.byteLength !== k) {
      throw new RangeError(`RSA_NO_PADDING requires exact length ${k}`);
    }
    em = message;
  } else {
    throw new Error(`Unsupported RSA padding: ${padding}`);
  }

  const m = bytesToBigInt(em);
  const c = modPow(m, e, n);
  return Buffer.from(bigIntToFixedBytes(c, k));
}

export default {
  constants,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  createHash,
  createHmac,
  hkdf,
  hkdfSync,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
};
