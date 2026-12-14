#!/usr/bin/env node
/**
 * 占位图标生成器：**纯色底 + 几何块字母 S**，没有品牌素材，也不假装有。
 *
 * 产物（都在 `apps/desktop/build/`）：
 * - `icon.ico`：256×256，32 位 BGRA + AND 掩码（BMP-in-ICO，Windows 从 Vista 起都认）；
 * - `icon.png`：512×512，Linux 用；macOS 的 icns 由 electron-builder 在 macOS 上从这个 png 转。
 *
 * 为什么手写编码而不是引一个图形库：仓库里没有图片素材，为了两个文件不值得多一条依赖。
 * PNG 用 `node:zlib`，ICO 是 16 字节目录项 + DIB 头 + 像素，够写。形状用矩形拼，
 * 256 / 512 上是整数像素，不需要抗锯齿——它本来就该是"能看清的占位块"，不是 logo。
 *
 * 换品牌图标时直接覆盖这两个文件（或只改这里的常量）即可，别的都不用动。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'apps/desktop/build',
);

/** 底色与字母色：深灰蓝 + 近白。没有渐变、没有阴影，缩小后不失真。 */
const BACKGROUND = [0x1f, 0x29, 0x33, 0xff];
const LETTER = [0xf2, 0xf4, 0xf6, 0xff];

/**
 * 画一个几何 S：上横、左竖、中横、右竖、下横，五块矩形。
 *
 * 尺寸全部按边长比例算，所以 256 与 512 的形状完全一致。
 */
function drawS(size) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let index = 0; index < size * size; index += 1) {
    pixels[index * 4] = BACKGROUND[0];
    pixels[index * 4 + 1] = BACKGROUND[1];
    pixels[index * 4 + 2] = BACKGROUND[2];
    pixels[index * 4 + 3] = BACKGROUND[3];
  }

  const width = Math.round(size * 0.4);
  const height = Math.round(size * 0.6);
  const x0 = Math.round((size - width) / 2);
  const y0 = Math.round((size - height) / 2);
  const thickness = Math.round(width * 0.28);
  const middleTop = y0 + Math.round((height - thickness) / 2);

  /** 填一块矩形（左上角 x/y，宽高），越界自动裁掉。 */
  const fill = (x, y, w, h) => {
    for (let row = Math.max(0, y); row < Math.min(size, y + h); row += 1) {
      for (let col = Math.max(0, x); col < Math.min(size, x + w); col += 1) {
        const offset = (row * size + col) * 4;
        pixels[offset] = LETTER[0];
        pixels[offset + 1] = LETTER[1];
        pixels[offset + 2] = LETTER[2];
        pixels[offset + 3] = LETTER[3];
      }
    }
  };

  fill(x0, y0, width, thickness); // 上横
  fill(x0, y0, thickness, middleTop - y0 + thickness); // 左竖（连到中横）
  fill(x0, middleTop, width, thickness); // 中横
  fill(x0 + width - thickness, middleTop, thickness, y0 + height - middleTop); // 右竖（连到下横）
  fill(x0, y0 + height - thickness, width, thickness); // 下横

  return pixels;
}

/* ------------------------------------------------------------------ PNG */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** 8 位 RGBA、无隔行、每行一条 filter=0（我们画的是纯色块，不做预测编码）。 */
function encodePng(pixels, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.writeUInt8(8, 8); // bit depth
  header.writeUInt8(6, 9); // color type: RGBA
  header.writeUInt8(0, 10); // deflate
  header.writeUInt8(0, 11); // adaptive filtering
  header.writeUInt8(0, 12); // no interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let row = 0; row < size; row += 1) {
    raw[row * (stride + 1)] = 0;
    pixels.copy(raw, row * (stride + 1) + 1, row * stride, row * stride + stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ ICO */

/**
 * BMP-in-ICO：DIB 头的高度写两倍（XOR 图 + AND 掩码），像素是自下而上的 BGRA。
 * 掩码全 0 = 全不透明；32 位图的 alpha 通道说了算，掩码只是格式要求。
 */
function encodeIco(pixels, size) {
  const xor = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const source = ((size - 1 - row) * size + col) * 4;
      const target = (row * size + col) * 4;
      xor[target] = pixels[source + 2];
      xor[target + 1] = pixels[source + 1];
      xor[target + 2] = pixels[source];
      xor[target + 3] = pixels[source + 3];
    }
  }
  const mask = Buffer.alloc(Math.ceil(size / 8) * size);

  const dib = Buffer.alloc(40);
  dib.writeUInt32LE(40, 0); // BITMAPINFOHEADER
  dib.writeInt32LE(size, 4); // width
  dib.writeInt32LE(size * 2, 8); // height：XOR + AND
  dib.writeUInt16LE(1, 12); // planes
  dib.writeUInt16LE(32, 14); // bit count
  dib.writeUInt32LE(0, 16); // BI_RGB
  dib.writeUInt32LE(xor.length + mask.length, 20);
  const image = Buffer.concat([dib, xor, mask]);

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count

  // 目录项：宽/高 0 表示 256
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size === 256 ? 0 : size, 0);
  entry.writeUInt8(size === 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2); // 调色板色数
  entry.writeUInt8(0, 3); // 保留
  entry.writeUInt16LE(1, 4); // 色彩平面
  entry.writeUInt16LE(32, 6); // 位深
  entry.writeUInt32LE(image.length, 8);
  entry.writeUInt32LE(header.length + entry.length, 12);

  return Buffer.concat([header, entry, image]);
}

/* ------------------------------------------------------------------ main */

await mkdir(OUT_DIR, { recursive: true });
await writeFile(path.join(OUT_DIR, 'icon.png'), encodePng(drawS(512), 512));
await writeFile(path.join(OUT_DIR, 'icon.ico'), encodeIco(drawS(256), 256));

console.log(`占位图标已写入 ${OUT_DIR}（icon.ico 256×256 / icon.png 512×512）`);
