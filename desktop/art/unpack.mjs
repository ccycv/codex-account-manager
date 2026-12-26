// Convert Tripo's meshopt-packed GLB to a self-contained GLB for Blender import.
import fs from 'node:fs';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
const [, , source, target] = process.argv;
const bytes = fs.readFileSync(source);
const length = bytes.readUInt32LE(12);
const scene = JSON.parse(bytes.subarray(20, 20 + length));
const data = bytes.subarray(28 + length);
const extension = 'EXT_meshopt_compression';
await MeshoptDecoder.ready;
const chunks = [];
let offset = 0;
for (const view of scene.bufferViews) {
  const part = view.extensions?.[extension];
  const buffer = Buffer.alloc((view.byteLength + 3) & ~3);
  if (part) {
    MeshoptDecoder.decodeGltfBuffer(buffer.subarray(0, view.byteLength), part.count, part.byteStride,
      data.subarray(part.byteOffset || 0, (part.byteOffset || 0) + part.byteLength), part.mode, part.filter);
    delete view.extensions[extension];
  } else {
    data.copy(buffer, 0, view.byteOffset || 0, (view.byteOffset || 0) + view.byteLength);
  }
  view.buffer = 0;
  view.byteOffset = offset;
  chunks.push(buffer);
  offset += buffer.length;
}
scene.buffers = [{ byteLength: offset }];
for (const prop of ['extensionsUsed', 'extensionsRequired']) {
  if (scene[prop]) scene[prop] = scene[prop].filter(name => name !== extension);
}
const json = Buffer.from(JSON.stringify(scene));
const header = Buffer.alloc(20 + ((json.length + 3) & ~3) + 8, 32);
header.write('glTF');
header.writeUInt32LE(2, 4);
header.writeUInt32LE(header.length + offset, 8);
header.writeUInt32LE(header.length - 28, 12);
header.write('JSON', 16);
json.copy(header, 20);
header.writeUInt32LE(offset, header.length - 8);
header.write('BIN\0', header.length - 4);
fs.writeFileSync(target, Buffer.concat([header, ...chunks]));
