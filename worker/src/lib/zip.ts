/** 极简的单文件 ZIP（仅存储、不压缩），用于绕过发信渠道对个别扩展名的限制 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const d = date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** 生成一个只包含一个文件的 zip（UTF-8 文件名） */
export function zipSingleFile(filename: string, data: Uint8Array, date = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const name = enc.encode(filename);
  if (name.length > 0xffff) throw new Error('文件名过长，无法打包');
  if (data.byteLength > 0xfffffffe) throw new Error('文件过大，无法打包');
  const crc = crc32(data);
  const { time, date: dosDate } = dosDateTime(date);
  const localSize = 30 + name.length;
  const centralSize = 46 + name.length;
  const total = localSize + data.byteLength + centralSize + 22;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let off = 0;

  // local file header
  view.setUint32(off, 0x04034b50, true); off += 4;
  view.setUint16(off, 20, true); off += 2; // version needed
  view.setUint16(off, 0x0800, true); off += 2; // UTF-8 file name
  view.setUint16(off, 0, true); off += 2; // stored
  view.setUint16(off, time, true); off += 2;
  view.setUint16(off, dosDate, true); off += 2;
  view.setUint32(off, crc, true); off += 4;
  view.setUint32(off, data.byteLength, true); off += 4;
  view.setUint32(off, data.byteLength, true); off += 4;
  view.setUint16(off, name.length, true); off += 2;
  view.setUint16(off, 0, true); off += 2; // extra length
  out.set(name, off); off += name.length;
  out.set(data, off); off += data.byteLength;

  // central directory
  const centralOffset = off;
  view.setUint32(off, 0x02014b50, true); off += 4;
  view.setUint16(off, 20, true); off += 2; // version made by
  view.setUint16(off, 20, true); off += 2; // version needed
  view.setUint16(off, 0x0800, true); off += 2;
  view.setUint16(off, 0, true); off += 2;
  view.setUint16(off, time, true); off += 2;
  view.setUint16(off, dosDate, true); off += 2;
  view.setUint32(off, crc, true); off += 4;
  view.setUint32(off, data.byteLength, true); off += 4;
  view.setUint32(off, data.byteLength, true); off += 4;
  view.setUint16(off, name.length, true); off += 2;
  view.setUint16(off, 0, true); off += 2; // extra
  view.setUint16(off, 0, true); off += 2; // comment
  view.setUint16(off, 0, true); off += 2; // disk start
  view.setUint16(off, 0, true); off += 2; // internal attrs
  view.setUint32(off, 0, true); off += 4; // external attrs
  view.setUint32(off, 0, true); off += 4; // local header offset
  out.set(name, off); off += name.length;

  // end of central directory
  view.setUint32(off, 0x06054b50, true); off += 4;
  view.setUint16(off, 0, true); off += 2;
  view.setUint16(off, 0, true); off += 2;
  view.setUint16(off, 1, true); off += 2;
  view.setUint16(off, 1, true); off += 2;
  view.setUint32(off, centralSize, true); off += 4;
  view.setUint32(off, centralOffset, true); off += 4;
  view.setUint16(off, 0, true); off += 2;

  return out;
}
