// Reads a file's real type and pixel size from its first bytes, so a URL
// import does not have to trust the Content-Type a remote server sends.

export type Sniffed = {
  mimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "video/mp4" | "video/quicktime";
  width: number | null;
  height: number | null;
};

const ascii = (b: Uint8Array, start: number, end: number) => String.fromCharCode(...b.subarray(start, end));
const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u24le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1];
    if (marker === 0xff) {
      o += 1; // padding
      continue;
    }
    // Start-of-frame markers carry the size. C4, C8 and CC are not frames.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      o += 2; // markers without a length
      continue;
    }
    o += 2 + u16be(b, o + 2);
  }
  return null;
}

function webpSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 30) return null;
  const chunk = ascii(b, 12, 16);
  if (chunk === "VP8X") return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  if (chunk === "VP8 ") return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** Returns null for anything that is not a JPEG, PNG, GIF, WebP, MP4 or MOV. */
export function sniffMedia(b: Uint8Array): Sniffed | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const size = jpegSize(b);
    return { mimeType: "image/jpeg", width: size?.width ?? null, height: size?.height ?? null };
  }
  if (u32be(b, 0) === 0x89504e47 && u32be(b, 4) === 0x0d0a1a0a) {
    const hasHeader = b.length >= 24 && ascii(b, 12, 16) === "IHDR";
    return { mimeType: "image/png", width: hasHeader ? u32be(b, 16) : null, height: hasHeader ? u32be(b, 20) : null };
  }
  if (ascii(b, 0, 4) === "GIF8") {
    return { mimeType: "image/gif", width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {
    const size = webpSize(b);
    return { mimeType: "image/webp", width: size?.width ?? null, height: size?.height ?? null };
  }
  if (ascii(b, 4, 8) === "ftyp") {
    return { mimeType: ascii(b, 8, 12) === "qt  " ? "video/quicktime" : "video/mp4", width: null, height: null };
  }
  return null;
}
