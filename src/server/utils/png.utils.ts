import { PNG } from "pngjs";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function normalizePngLineEndings(source: Uint8Array): Buffer {
    const out = Buffer.allocUnsafe(source.length);
    let writeIdx = 0;
    for (let i = 0; i < source.length; i++) {
        if (source[i] === 0x0d && i + 1 < source.length && source[i + 1] === 0x0a) {
            out[writeIdx++] = 0x0a;
            i++;
        } else {
            out[writeIdx++] = source[i];
        }
    }
    return out.subarray(0, writeIdx);
}

export function isValidPng(buffer: Buffer): boolean {
    if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return false;
    }
    try {
        PNG.sync.read(buffer);
        return true;
    } catch {
        return false;
    }
}

export function toUsablePngBuffer(source: Uint8Array): Buffer {
    const rawBuffer = Buffer.from(source.buffer, source.byteOffset, source.byteLength);

    // Fast path: standard valid PNG starts with exact 8-byte signature and parses cleanly
    if (rawBuffer.length >= 8 && rawBuffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        try {
            PNG.sync.read(rawBuffer);
            return Buffer.from(rawBuffer);
        } catch {
            // Fall through to CRLF normalization
        }
    }

    const normalizedBuffer = normalizePngLineEndings(source);
    if (isValidPng(normalizedBuffer)) {
        return normalizedBuffer;
    }

    return Buffer.from(rawBuffer);
}
