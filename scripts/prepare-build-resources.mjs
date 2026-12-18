import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const BUILD_DIR = path.resolve(process.cwd(), 'build');

// CRC32 table for valid PNG encoding
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pointInRoundedRect(x, y, size, radius) {
  const inset = size * 0.06;
  const min = inset;
  const max = size - inset;
  if (x < min || x > max || y < min || y > max) return false;
  const rx = Math.max(min + radius - x, 0, x - (max - radius));
  const ry = Math.max(min + radius - y, 0, y - (max - radius));
  return rx * rx + ry * ry <= radius * radius;
}

function pointInHexagon(dx, dy, radius) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ay > radius * 0.8660254) return false;
  return ax * 0.8660254 + ay * 0.5 <= radius * 0.8660254;
}

function renderBeeClawIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const cornerRadius = size * 0.2;
  const outerHex = size * 0.31;
  const innerHex = size * 0.17;
  const centerDot = size * 0.065;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      if (!pointInRoundedRect(x + 0.5, y + 0.5, size, cornerRadius)) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.hypot(dx, dy);

      // Base dark obsidian gradient
      const grad = Math.min(1, y / size);
      let r = Math.round(24 + grad * 10);
      let g = Math.round(27 + grad * 10);
      let b = Math.round(36 + grad * 14);

      if (pointInHexagon(dx, dy, outerHex) && !pointInHexagon(dx, dy, innerHex)) {
        // Amber gold honeycomb ring
        const warm = 1 - Math.min(1, (y - size * 0.2) / (size * 0.6));
        r = 245;
        g = Math.round(158 + warm * 40);
        b = Math.round(11 + warm * 24);
      } else if (dist <= centerDot) {
        // Warm amber core dot
        r = 251;
        g = 191;
        b = 36;
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function buildIcoFromPngs(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

function buildIcnsFromPngs(chunks) {
  const encodedChunks = chunks.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(encodedChunks);
  const fileHead = Buffer.alloc(8);
  fileHead.write('icns', 0, 4, 'ascii');
  fileHead.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([fileHead, body]);
}

const ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
  </dict>
</plist>
`;

function main() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  const png16 = encodePngRgba(16, 16, renderBeeClawIconRgba(16));
  const png32 = encodePngRgba(32, 32, renderBeeClawIconRgba(32));
  const png48 = encodePngRgba(48, 48, renderBeeClawIconRgba(48));
  const png128 = encodePngRgba(128, 128, renderBeeClawIconRgba(128));
  const png256 = encodePngRgba(256, 256, renderBeeClawIconRgba(256));
  const png512 = encodePngRgba(512, 512, renderBeeClawIconRgba(512));

  fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), png512);
  fs.writeFileSync(
    path.join(BUILD_DIR, 'icon.ico'),
    buildIcoFromPngs([
      { size: 16, png: png16 },
      { size: 32, png: png32 },
      { size: 48, png: png48 },
      { size: 256, png: png256 },
    ]),
  );
  fs.writeFileSync(
    path.join(BUILD_DIR, 'icon.icns'),
    buildIcnsFromPngs([
      { type: 'ic07', png: png128 },
      { type: 'ic08', png: png256 },
      { type: 'ic09', png: png512 },
    ]),
  );
  fs.writeFileSync(path.join(BUILD_DIR, 'entitlements.mac.plist'), ENTITLEMENTS_PLIST, 'utf8');

  process.stdout.write(`[prepare-build-resources] Generated icon.png, icon.ico, icon.icns, entitlements.mac.plist in ${BUILD_DIR}\n`);
}

main();
