export const inputImageByteLimit = 768 * 1024;
export const inputImagePixelLimit = 12_000_000;
export type InputImageMimeType = "image/png" | "image/jpeg";

export function isInputImageMimeType(value: unknown): value is InputImageMimeType {
  return value === "image/png" || value === "image/jpeg";
}

// Check structure and dimensions without decoding the compressed pixels.
export function readInputImage(data: Uint8Array, mimeType: InputImageMimeType, byteLimit = inputImageByteLimit) {
  if (data.byteLength > byteLimit) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = mimeType === "image/png" ? pngSize(view) : jpegSize(view, data);
  if (size && size.width > 0 && size.height > 0 && size.width * size.height <= inputImagePixelLimit) return size;
}

function pngSize(data: DataView) {
  if (data.byteLength < 33 || data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a ||
      data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return;
  let imageDataBytes: number | undefined;
  let dataEnded = false;
  for (let offset = 33; offset + 12 <= data.byteLength;) {
    const length = data.getUint32(offset);
    const type = data.getUint32(offset + 4);
    const end = offset + 12 + length;
    if (end > data.byteLength || type === 0x49484452) return; // IHDR is first and unique.
    if (type === 0x49454e44) { // IEND
      if (length === 0 && end === data.byteLength && imageDataBytes) {
        return { width: data.getUint32(16), height: data.getUint32(20) };
      }
      return;
    }
    if (type === 0x49444154) { // IDAT
      if (dataEnded) return;
      imageDataBytes = (imageDataBytes ?? 0) + length;
    } else if (imageDataBytes !== undefined) {
      dataEnded = true;
    }
    offset = end;
  }
}

function jpegSize(data: DataView, bytes: Uint8Array) {
  if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return;
  let size: { width: number; height: number } | undefined;
  let hasScan = false;
  let offset = 2;
  while (offset < data.byteLength && data.getUint8(offset++) === 0xff) {
    while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
    if (offset === data.byteLength) return;
    const marker = data.getUint8(offset++);
    if (marker === 0xd9) return hasScan ? size : undefined; // EOI
    if (marker === 0x01) continue; // TEM has no length field.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > data.byteLength) return;
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > data.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size || length < 11 || length !== 8 + 3 * data.getUint8(offset + 7)) return;
      size = { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
    } else if (marker === 0xda) { // SOS precedes entropy-coded bytes.
      if (!size || length < 8 || length !== 6 + 2 * data.getUint8(offset + 2)) return;
      const nextMarker = endOfJpegScan(bytes, offset + length);
      if (nextMarker === undefined) return;
      hasScan = true;
      offset = nextMarker;
      continue;
    }
    offset += length;
  }
}

function endOfJpegScan(bytes: Uint8Array, offset: number) {
  let hasData = false;
  while (offset < bytes.byteLength) {
    const markerStart = bytes.indexOf(0xff, offset);
    if (markerStart === -1) return;
    hasData ||= markerStart > offset;
    let markerOffset = markerStart + 1;
    while (bytes[markerOffset] === 0xff) markerOffset++;
    const marker = bytes[markerOffset];
    if (marker === undefined) return;
    if (marker === 0) hasData = true; // FF 00 encodes a literal FF byte.
    else if (marker < 0xd0 || marker > 0xd7) return hasData ? markerStart : undefined;
    // Restart markers belong to the current scan.
    offset = markerOffset + 1;
  }
}
