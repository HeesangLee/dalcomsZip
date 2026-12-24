'use strict';
const zlib = require('zlib');
const fs = require('fs/promises');
const path = require('path');

/** 이름 바이트까지 직접 지정할 수 있는 무압축 zip 생성기 */
async function rawZip(file, items, { utf8Flag = true } = {}) {
  const parts = []; const cd = []; let off = 0;
  for (const [name, data] of items) {
    const raw = Buffer.isBuffer(name) ? name : Buffer.from(name);
    const d = Buffer.from(data);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(utf8Flag ? 0x800 : 0, 2); h.writeUInt16LE(0x5a21, 8);
    h.writeUInt32LE(zlib.crc32(d), 10); h.writeUInt32LE(d.length, 14); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(raw.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), h, raw, d]);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(off, 10);
    cd.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), h, tail, raw]));
    parts.push(local); off += local.length;
  }
  const c = Buffer.concat(cd); const e = Buffer.alloc(22);
  e.write('PK\x05\x06', 0, 'latin1'); e.writeUInt16LE(items.length, 8); e.writeUInt16LE(items.length, 10); e.writeUInt32LE(c.length, 12); e.writeUInt32LE(off, 16);
  await fs.writeFile(file, Buffer.concat([...parts, c, e]));
  return file;
}

/** 폴더 전체를 { 상대경로: 내용 } 으로 */
async function tree(dir) {
  const out = {};
  const walk = async (r) => {
    for (const it of await fs.readdir(path.join(dir, r), { withFileTypes: true })) {
      const p = path.posix.join(r, it.name);
      if (it.isDirectory()) await walk(p); else if (it.isFile()) out[p] = await fs.readFile(path.join(dir, p), 'utf8'); else out[p] = '<link>';
    }
  };
  await walk('');
  return out;
}
module.exports = { rawZip, tree };
