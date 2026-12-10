import { describe, expect, test } from "bun:test";
import * as nodeCrypto from "node:crypto";
import { Buffer as ShimBuffer } from "./buffer.js";
import * as shimCrypto from "./crypto.js";
import * as shimThrift from "./thrift.js";

describe("Vyline Edge pure-JS crypto & buffer shims", () => {
  test("Buffer.subarray returns a Buffer with readUInt16BE and BigInt methods", () => {
    const buf = ShimBuffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]);
    const sub = buf.subarray(1);
    expect(sub instanceof ShimBuffer).toBe(true);
    expect(sub.readUInt16BE(0)).toBe(0x0203);
    expect(sub.readBigUInt64BE(0)).toBe(0x0203040506070809n);
    const out = ShimBuffer.alloc(8);
    out.writeBigInt64BE(0x1122334455667788n, 0);
    expect(out.toString("hex")).toBe("1122334455667788");
  });

  test("SHA-256, SHA-1, MD5, HMAC-SHA256, HMAC-SHA1 match node:crypto", () => {
    const payload = "Vyline Edge 1.0 portable worker test こんにちは";
    for (const alg of ["sha256", "sha512", "sha1", "md5"] as const) {
      const expected = nodeCrypto.createHash(alg).update(payload).digest("hex");
      const actual = shimCrypto.createHash(alg).update(payload).digest("hex");
      expect(actual).toBe(expected);
    }
    const key = ShimBuffer.from("super-secret-hmac-key");
    for (const alg of ["sha256", "sha1"] as const) {
      const expected = nodeCrypto.createHmac(alg, key).update(payload).digest("base64");
      const actual = shimCrypto.createHmac(alg, key).update(payload).digest("base64");
      expect(actual).toBe(expected);
    }
  });

  test("HKDF-SHA256 matches node:crypto (E2EE FileEncryption 76-byte derivation)", async () => {
    const ikm = nodeCrypto.randomBytes(32);
    const expected = Buffer.from(
      nodeCrypto.hkdfSync("sha256", ikm, new Uint8Array(0), "FileEncryption", 76),
    );
    const actual = await new Promise<Buffer>((resolve, reject) => {
      shimCrypto.hkdf("sha256", ikm, new Uint8Array(0), "FileEncryption", 76, (err, derived) => {
        if (err) reject(err);
        else resolve(Buffer.from(derived));
      });
    });
    expect(actual.toString("hex")).toBe(expected.toString("hex"));
  });

  test("AES-128-CBC & AES-256-CBC (with and without padding) match node:crypto", () => {
    const iv = nodeCrypto.randomBytes(16);
    for (const [alg, keyLen] of [
      ["aes-128-cbc", 16],
      ["aes-256-cbc", 32],
    ] as const) {
      const key = nodeCrypto.randomBytes(keyLen);
      const plaintext = Buffer.from("Hello LINE Legy / E2EE CBC payload! 0123456789");

      // Padded encrypt & decrypt
      const nEnc = nodeCrypto.createCipheriv(alg, key, iv);
      const expectedCt = Buffer.concat([nEnc.update(plaintext), nEnc.final()]);

      const sEnc = shimCrypto.createCipheriv(alg, key, iv);
      const actualCt = ShimBuffer.concat([sEnc.update(plaintext) as Uint8Array, sEnc.final()]);
      expect(Buffer.from(actualCt).toString("hex")).toBe(expectedCt.toString("hex"));

      const sDec = shimCrypto.createDecipheriv(alg, key, iv);
      const actualPt = ShimBuffer.concat([sDec.update(actualCt) as Uint8Array, sDec.final()]);
      expect(Buffer.from(actualPt).toString("utf8")).toBe(plaintext.toString("utf8"));

      // No-padding encrypt & decrypt (exact 32-byte block)
      const block = nodeCrypto.randomBytes(32);
      const nNoPad = nodeCrypto.createCipheriv(alg, key, iv);
      nNoPad.setAutoPadding(false);
      const expectedNoPad = Buffer.concat([nNoPad.update(block), nNoPad.final()]);

      const sNoPad = shimCrypto.createCipheriv(alg, key, iv);
      sNoPad.setAutoPadding(false);
      const actualNoPad = ShimBuffer.concat([sNoPad.update(block) as Uint8Array, sNoPad.final()]);
      expect(Buffer.from(actualNoPad).toString("hex")).toBe(expectedNoPad.toString("hex"));

      const sDecNoPad = shimCrypto.createDecipheriv(alg, key, iv);
      sDecNoPad.setAutoPadding(false);
      const recovered = ShimBuffer.concat([sDecNoPad.update(actualNoPad) as Uint8Array, sDecNoPad.final()]);
      expect(Buffer.from(recovered).toString("hex")).toBe(block.toString("hex"));
    }
  });

  test("AES-256-ECB (no padding, E2EE keychain) matches node:crypto", () => {
    const key = nodeCrypto.randomBytes(32);
    const block = nodeCrypto.randomBytes(32);

    const nEnc = nodeCrypto.createCipheriv("aes-256-ecb", key, null);
    nEnc.setAutoPadding(false);
    const expected = Buffer.concat([nEnc.update(block), nEnc.final()]);

    const sEnc = shimCrypto.createCipheriv("aes-256-ecb", key, new Uint8Array(0));
    sEnc.setAutoPadding(false);
    const actual = ShimBuffer.concat([sEnc.update(block) as Uint8Array, sEnc.final()]);
    expect(Buffer.from(actual).toString("hex")).toBe(expected.toString("hex"));
  });

  test("AES-256-GCM with AAD & authTag matches node:crypto bidirectionally", () => {
    const key = nodeCrypto.randomBytes(32);
    const iv = nodeCrypto.randomBytes(12);
    const aad = Buffer.from("line-e2ee-v2-aad");
    const pt = Buffer.from('{"text":"secret message"}');

    const sEnc = shimCrypto.createCipheriv("aes-256-gcm", key, iv);
    sEnc.setAAD(aad);
    const ct = ShimBuffer.concat([sEnc.update(pt) as Uint8Array, sEnc.final()]);
    const tag = sEnc.getAuthTag();

    // Decrypt using real node:crypto
    const nDec = nodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
    nDec.setAAD(aad);
    nDec.setAuthTag(tag);
    const decryptedByNode = Buffer.concat([nDec.update(ct), nDec.final()]);
    expect(decryptedByNode.toString("utf8")).toBe(pt.toString("utf8"));

    // Decrypt using shim
    const sDec = shimCrypto.createDecipheriv("aes-256-gcm", key, iv);
    sDec.setAAD(aad);
    sDec.setAuthTag(tag);
    const decryptedByShim = ShimBuffer.concat([sDec.update(ct) as Uint8Array, sDec.final()]);
    expect(Buffer.from(decryptedByShim).toString("utf8")).toBe(pt.toString("utf8"));

    // Tampered tag must fail
    const badTag = Buffer.from(tag);
    badTag[0] ^= 0xff;
    const sBad = shimCrypto.createDecipheriv("aes-256-gcm", key, iv);
    sBad.setAAD(aad);
    sBad.setAuthTag(badTag);
    expect(() => {
      sBad.update(ct);
      sBad.final();
    }).toThrow();

    // Non-16-byte GCM auth tag must be rejected immediately
    const sShortTag = shimCrypto.createDecipheriv("aes-256-gcm", key, iv);
    expect(() => sShortTag.setAuthTag(Buffer.alloc(12))).toThrow(RangeError);
  });

  test("AES-256-CTR streaming across unaligned chunks matches node:crypto byte-for-byte", () => {
    const key = nodeCrypto.randomBytes(32);
    const iv = nodeCrypto.randomBytes(16);
    const data = nodeCrypto.randomBytes(103); // non-multiple of 16

    const nEnc = nodeCrypto.createCipheriv("aes-256-ctr", key, iv);
    const expected = Buffer.concat([nEnc.update(data), nEnc.final()]);

    // Feed through shim in irregular chunks: 5, 11, 17, 3, 32, 35
    const splits = [5, 16, 33, 36, 68, 103];
    const sEnc = shimCrypto.createCipheriv("aes-256-ctr", key, iv);
    const parts: Uint8Array[] = [];
    let prev = 0;
    for (const end of splits) {
      parts.push(sEnc.update(data.subarray(prev, end)) as Uint8Array);
      prev = end;
    }
    parts.push(sEnc.final());
    const actual = Buffer.concat(parts.map((p) => Buffer.from(p)));
    expect(actual.toString("hex")).toBe(expected.toString("hex"));

    // Decrypt back in different irregular chunks
    const sDec = shimCrypto.createDecipheriv("aes-256-ctr", key, iv);
    const decParts = [
      sDec.update(actual.subarray(0, 7)) as Uint8Array,
      sDec.update(actual.subarray(7, 50)) as Uint8Array,
      sDec.update(actual.subarray(50)) as Uint8Array,
      sDec.final(),
    ];
    expect(Buffer.concat(decParts.map((p) => Buffer.from(p))).toString("hex")).toBe(
      data.toString("hex"),
    );
  });

  test("RSA publicEncrypt (OAEP-SHA1 SPKI & PKCS#1 v1.5) decrypts cleanly with real node:crypto", () => {
    const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const aesKey = nodeCrypto.randomBytes(16);
    const encryptedOaep = shimCrypto.publicEncrypt(
      {
        key: publicKey,
        padding: shimCrypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha1",
      },
      aesKey,
    );
    const decryptedOaep = nodeCrypto.privateDecrypt(
      {
        key: privateKey,
        padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha1",
      },
      encryptedOaep,
    );
    expect(decryptedOaep.toString("hex")).toBe(aesKey.toString("hex"));

    const msg = Buffer.from("line-session-key-test");
    const encryptedPkcs1 = shimCrypto.publicEncrypt(
      {
        key: publicKey,
        padding: shimCrypto.constants.RSA_PKCS1_PADDING,
      },
      msg,
    );
    // Node/Bun disables RSA_PKCS1_PADDING in privateDecrypt (CVE-2023-46809); verify raw RSA block format.
    const rawBlock = nodeCrypto.privateDecrypt(
      {
        key: privateKey,
        padding: nodeCrypto.constants.RSA_NO_PADDING,
      },
      encryptedPkcs1,
    );
    expect(rawBlock[0]).toBe(0x00);
    expect(rawBlock[1]).toBe(0x02);
    const sepIdx = rawBlock.indexOf(0x00, 2);
    expect(sepIdx).toBeGreaterThanOrEqual(10);
    expect(rawBlock.subarray(sepIdx + 1).toString("utf8")).toBe(msg.toString("utf8"));
  });

  test("timingSafeEqual, randomInt, randomBytes, randomUUID", () => {
    const a = ShimBuffer.from("abcd");
    const b = ShimBuffer.from("abcd");
    const c = ShimBuffer.from("abce");
    expect(shimCrypto.timingSafeEqual(a, b)).toBe(true);
    expect(shimCrypto.timingSafeEqual(a, c)).toBe(false);
    expect(() => shimCrypto.timingSafeEqual(a, ShimBuffer.from("abc"))).toThrow(RangeError);
    for (let i = 0; i < 20; i++) {
      const pin = shimCrypto.randomInt(100000, 1000000);
      expect(pin).toBeGreaterThanOrEqual(100000);
      expect(pin).toBeLessThan(1000000);
    }
    expect(shimCrypto.randomBytes(32).length).toBe(32);
    expect(shimCrypto.randomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test("Pure-JS Thrift TCompactProtocol & TBinaryProtocol round-trip", () => {
    for (const Protocol of [shimThrift.TCompactProtocol, shimThrift.TBinaryProtocol]) {
      const chunks: Buffer[] = [];
      const outTransport = new shimThrift.TBufferedTransport(undefined, (buf: Buffer) => {
        if (buf) chunks.push(Buffer.from(buf));
      });
      const outProto = new Protocol(outTransport);
      outProto.writeMessageBegin("getProfile", shimThrift.Thrift.MessageType.CALL, 1);
      outProto.writeStructBegin("getProfile_args");
      outProto.writeFieldBegin("syncReason", shimThrift.Thrift.Type.I32, 1);
      outProto.writeI32(3);
      outProto.writeFieldEnd();
      outProto.writeFieldStop();
      outProto.writeStructEnd();
      outProto.writeMessageEnd();
      outTransport.flush();

      const wire = Buffer.concat(chunks);
      expect(wire.length).toBeGreaterThan(0);

      const inTransport = new shimThrift.TFramedTransport(wire);
      const inProto = new Protocol(inTransport);
      const header = inProto.readMessageBegin();
      expect(header.fname).toBe("getProfile");
      inProto.readStructBegin();
      const field = inProto.readFieldBegin();
      expect(field.fid).toBe(1);
      expect(inProto.readI32()).toBe(3);
      inProto.readFieldEnd();
      const stop = inProto.readFieldBegin();
      expect(stop.ftype).toBe(shimThrift.Thrift.Type.STOP);
    }
  });

  test("LegyEncryptedTransport encodes x-lcs RSA-OAEP-SHA1 + AES-128-CBC + XXHash32 HMAC cleanly", async () => {
    const { LegyEncryptedTransport, decodeLegyHeaders, encodeLegyHeaders } = await import(
      "../../packages/protocol/stack/base/request/legy.js"
    );

    const encodedHeaders = encodeLegyHeaders({ "x-lpqs": "/S4", "x-lt": "tok" });
    const decodedHeaders = decodeLegyHeaders(encodedHeaders);
    expect(decodedHeaders.headers).toEqual({ "x-lpqs": "/S4", "x-lt": "tok" });

    let capturedRequest: Request | null = null;
    const transport = new LegyEncryptedTransport("https://legy.test/enc");
    const req = new Request("https://legy.line-apps.com/S4", {
      method: "POST",
      headers: { "x-line-access": "dummy-jwt-token" },
      body: new Uint8Array([1, 2, 3, 4]),
    });

    const res = await transport.fetch(
      req,
      async (outerReq) => {
        capturedRequest = outerReq;
        // Return empty body (no decrypt needed since server owns private key)
        return new Response(new Uint8Array(0), { status: 200 });
      },
      { application: "IOSIPAD\t26.12.1\tiOS\t26.1", userAgent: "Line/26.12.1" },
    );
    expect(res.status).toBe(200);
    expect(capturedRequest).not.toBeNull();
    const xLcs = capturedRequest!.headers.get("x-lcs") ?? "";
    expect(xLcs.startsWith("0008")).toBe(true);
    // 2048-bit RSA OAEP ciphertext = 256 bytes = 344 base64 chars
    expect(Buffer.from(xLcs.slice(4), "base64").byteLength).toBe(256);
    expect(capturedRequest!.headers.get("x-le")).toBe("7");
    expect(capturedRequest!.headers.get("x-lap")).toBe("5");
  });
});
