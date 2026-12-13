// 同步检查文件头与容器结构，供存储、媒体传输和上传校验共用。完整解码由上传用例负责。
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface SupportedImageFormat {
  format: "png" | "jpeg" | "webp";
  mediaType: string;
  extension: string;
}

/** 同步识别受支持图片文件头（PNG / JPEG / WebP），供预置素材目录扫描使用。 */
export function detectImageFormat(data: Buffer): SupportedImageFormat | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { format: "png", mediaType: "image/png", extension: ".png" };
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    return { format: "jpeg", mediaType: "image/jpeg", extension: ".jpg" };
  }
  if (
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { format: "webp", mediaType: "image/webp", extension: ".webp" };
  }
  return null;
}

const PCM_FORMAT = 1;
const PCM_BITS = new Set([8, 16, 24, 32]);

/** 校验 PCM WAV 的容器边界、格式字段和完整音频帧。 */
export function isPcmWav(data: Buffer): boolean {
  if (
    data.length < 44 ||
    data.subarray(0, 4).toString("ascii") !== "RIFF" ||
    data.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    return false;
  }
  const riffSize = data.readUInt32LE(4);
  const riffEnd = riffSize + 8;
  if (riffSize < 36 || riffEnd !== data.length) {
    return false;
  }
  let offset = 12;
  let frameBytes = 0;
  let hasData = false;
  while (offset + 8 <= riffEnd) {
    const chunkId = data.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = data.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    if (payloadEnd > riffEnd) {
      return false;
    }
    if (chunkId === "fmt ") {
      if (chunkSize < 16 || frameBytes !== 0) {
        return false;
      }
      const format = data.readUInt16LE(payloadStart);
      const channels = data.readUInt16LE(payloadStart + 2);
      const sampleRate = data.readUInt32LE(payloadStart + 4);
      const byteRate = data.readUInt32LE(payloadStart + 8);
      const blockAlign = data.readUInt16LE(payloadStart + 12);
      const bits = data.readUInt16LE(payloadStart + 14);
      if (
        format !== PCM_FORMAT ||
        channels < 1 ||
        sampleRate < 1 ||
        !PCM_BITS.has(bits) ||
        blockAlign !== channels * (bits / 8) ||
        byteRate !== sampleRate * blockAlign
      ) {
        return false;
      }
      frameBytes = blockAlign;
    } else if (chunkId === "data") {
      if (frameBytes === 0 || chunkSize === 0 || chunkSize % frameBytes !== 0) {
        return false;
      }
      hasData = true;
    }
    offset = payloadEnd + (chunkSize % 2);
  }
  return offset === riffEnd && hasData;
}
