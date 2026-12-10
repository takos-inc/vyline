// Minimal pure-JS node:util shim for thrift protocol/transport modules in Workers.

export function inherits(
  ctor: { prototype: Record<string, unknown>; super_?: unknown },
  superCtor: { prototype: Record<string, unknown> },
): void {
  if (ctor === undefined || ctor === null) {
    throw new TypeError('The "ctor" argument must not be null or undefined');
  }
  if (superCtor === undefined || superCtor === null) {
    throw new TypeError('The "superCtor" argument must not be null or undefined');
  }
  ctor.super_ = superCtor;
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}

export function format(fmt?: unknown, ...args: unknown[]): string {
  if (typeof fmt !== "string") {
    return [fmt, ...args].map((item) => inspect(item)).join(" ");
  }
  let idx = 0;
  let out = fmt.replace(/%[sdifjoO%]/g, (token) => {
    if (token === "%%") return "%";
    if (idx >= args.length) return token;
    const val = args[idx++];
    switch (token) {
      case "%s":
        return String(val);
      case "%d":
      case "%i":
        return String(Number(val));
      case "%f":
        return String(Number(val));
      case "%j":
        try {
          return JSON.stringify(val);
        } catch {
          return "[Circular]";
        }
      case "%o":
      case "%O":
        return inspect(val);
      default:
        return token;
    }
  });
  while (idx < args.length) {
    out += ` ${inspect(args[idx++])}`;
  }
  return out;
}

export function inspect(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function deprecate<T extends (...args: unknown[]) => unknown>(fn: T): T {
  return fn;
}

export function promisify<TArgs extends unknown[], TRes>(
  fn: (...args: [...TArgs, (err: unknown, res?: TRes) => void]) => void,
): (...args: TArgs) => Promise<TRes> {
  return (...args: TArgs) =>
    new Promise<TRes>((resolve, reject) => {
      fn(...args, (err, res) => {
        if (err) reject(err);
        else resolve(res as TRes);
      });
    });
}

export const types = {
  isUint8Array: (v: unknown): v is Uint8Array => v instanceof Uint8Array,
  isArrayBufferView: (v: unknown): v is ArrayBufferView => ArrayBuffer.isView(v),
};

export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;

export default {
  inherits,
  format,
  inspect,
  deprecate,
  promisify,
  types,
  TextEncoder,
  TextDecoder,
};
