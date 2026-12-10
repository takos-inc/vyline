// Edge-safe stubs for desktop-only Node builtins referenced by unused code paths
// (such as filesystem OBS file-path uploads or Node undici HTTP/2 dispatchers).

function unavailable(name: string): never {
  throw new Error(`${name} is unavailable in Vyline Edge Worker mode`);
}

// node:fs
export function existsSync(): boolean {
  return false;
}
export function readFileSync(): never {
  unavailable("fs.readFileSync");
}
export function writeFileSync(): never {
  unavailable("fs.writeFileSync");
}
export function mkdirSync(): never {
  unavailable("fs.mkdirSync");
}
export function readdirSync(): never {
  unavailable("fs.readdirSync");
}
export function statSync(): never {
  unavailable("fs.statSync");
}
export function createReadStream(): never {
  unavailable("fs.createReadStream");
}
export function openAsBlob(): never {
  unavailable("fs.openAsBlob");
}

// node:fs/promises
export async function open(): Promise<never> {
  unavailable("fs/promises.open");
}
export async function rm(): Promise<never> {
  unavailable("fs/promises.rm");
}
export async function stat(): Promise<never> {
  unavailable("fs/promises.stat");
}
export async function readFile(): Promise<never> {
  unavailable("fs/promises.readFile");
}
export async function writeFile(): Promise<never> {
  unavailable("fs/promises.writeFile");
}
export async function mkdir(): Promise<never> {
  unavailable("fs/promises.mkdir");
}
export async function readdir(): Promise<never> {
  unavailable("fs/promises.readdir");
}

// node:path
export function dirname(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}
export function basename(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx < 0 ? p : p.slice(idx + 1);
}
export function join(...parts: string[]): string {
  return parts
    .filter((p) => p.length > 0)
    .join("/")
    .replace(/\/+/g, "/");
}
export function resolve(...parts: string[]): string {
  return join(...parts);
}

// node:os
export function homedir(): string {
  return "/";
}
export function tmpdir(): string {
  return "/tmp";
}
export function hostname(): string {
  return "vyline-edge";
}
export function release(): string {
  return "1.0.0";
}

// node:child_process
export function spawnSync(): never {
  unavailable("child_process.spawnSync");
}

// node:url
export function fileURLToPath(url: string | URL): string {
  return String(url).replace(/^file:\/\//, "");
}

// undici
export class Agent {
  constructor() {
    unavailable("undici.Agent");
  }
}

export default {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  createReadStream,
  openAsBlob,
  open,
  rm,
  stat,
  readFile,
  writeFile,
  mkdir,
  readdir,
  dirname,
  basename,
  join,
  resolve,
  homedir,
  tmpdir,
  hostname,
  release,
  spawnSync,
  fileURLToPath,
  Agent,
};
