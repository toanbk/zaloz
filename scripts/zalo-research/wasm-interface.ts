// Lists the imports and exports of a WebAssembly module (detects libzproto ABI changes).
// Usage: bun wasm-interface.ts libzproto.wasm
const bytes = await Bun.file(process.argv[2]).arrayBuffer();
const mod = await WebAssembly.compile(bytes);
console.log("IMPORTS", JSON.stringify(WebAssembly.Module.imports(mod).map(i => `${i.module}.${i.name}:${i.kind}`)));
console.log("EXPORTS", JSON.stringify(WebAssembly.Module.exports(mod).map(e => `${e.name}:${e.kind}`)));
