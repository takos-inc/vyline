import {
  Buffer as PureBuffer,
  INSPECT_MAX_BYTES,
  kMaxLength,
  SlowBuffer,
} from "../../../node_modules/.bun/buffer@5.7.1/node_modules/buffer/index.js";

// Patch Buffer 5.7.1 so .subarray() returns a Buffer instance (matching Node.js Buffer)
// and provide 64-bit BigInt readers/writers used by modern protocols.
const proto = PureBuffer.prototype as unknown as Record<string, unknown>;
const origSubarray = Uint8Array.prototype.subarray;

if (!(PureBuffer.alloc(2).subarray(0, 1) instanceof PureBuffer)) {
  proto.subarray = function subarray(start?: number, end?: number) {
    const view = origSubarray.call(this, start, end);
    Object.setPrototypeOf(view, PureBuffer.prototype);
    return view;
  };
}

function dv(buf: Uint8Array, offset: number): DataView {
  return new DataView(buf.buffer, buf.byteOffset + offset, 8);
}

if (typeof proto.readBigInt64BE !== "function") {
  proto.readBigInt64BE = function readBigInt64BE(this: Uint8Array, offset = 0): bigint {
    return dv(this, offset).getBigInt64(0, false);
  };
}
if (typeof proto.readBigUInt64BE !== "function") {
  proto.readBigUInt64BE = function readBigUInt64BE(this: Uint8Array, offset = 0): bigint {
    return dv(this, offset).getBigUint64(0, false);
  };
}
if (typeof proto.readBigInt64LE !== "function") {
  proto.readBigInt64LE = function readBigInt64LE(this: Uint8Array, offset = 0): bigint {
    return dv(this, offset).getBigInt64(0, true);
  };
}
if (typeof proto.readBigUInt64LE !== "function") {
  proto.readBigUInt64LE = function readBigUInt64LE(this: Uint8Array, offset = 0): bigint {
    return dv(this, offset).getBigUint64(0, true);
  };
}
if (typeof proto.writeBigInt64BE !== "function") {
  proto.writeBigInt64BE = function writeBigInt64BE(this: Uint8Array, value: bigint, offset = 0): number {
    dv(this, offset).setBigInt64(0, value, false);
    return offset + 8;
  };
}
if (typeof proto.writeBigUInt64BE !== "function") {
  proto.writeBigUInt64BE = function writeBigUInt64BE(this: Uint8Array, value: bigint, offset = 0): number {
    dv(this, offset).setBigUint64(0, value, false);
    return offset + 8;
  };
}
if (typeof proto.writeBigInt64LE !== "function") {
  proto.writeBigInt64LE = function writeBigInt64LE(this: Uint8Array, value: bigint, offset = 0): number {
    dv(this, offset).setBigInt64(0, value, true);
    return offset + 8;
  };
}
if (typeof proto.writeBigUInt64LE !== "function") {
  proto.writeBigUInt64LE = function writeBigUInt64LE(this: Uint8Array, value: bigint, offset = 0): number {
    dv(this, offset).setBigUint64(0, value, true);
    return offset + 8;
  };
}

export const Buffer = PureBuffer;
export const constants = {
  MAX_LENGTH: kMaxLength,
  MAX_STRING_LENGTH: 0x1fffffe8,
};
export { INSPECT_MAX_BYTES, kMaxLength, SlowBuffer };
export default {
  Buffer: PureBuffer,
  SlowBuffer,
  INSPECT_MAX_BYTES,
  kMaxLength,
  constants,
};
