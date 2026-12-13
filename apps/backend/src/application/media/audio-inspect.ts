import type { InspectedAudio } from "../../domain/voice.js";
import { isPcmWav } from "../../infra/media-formats.js";
export { isPcmWav } from "../../infra/media-formats.js";

/** 只按文件头识别参考音频格式，解码与时长校验由语音服务负责。 */
export function inspectAudio(data: Buffer): InspectedAudio | null {
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WAVE") {
    return { mediaType: "audio/wav", extension: ".wav" };
  }
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "fLaC") {
    return { mediaType: "audio/flac", extension: ".flac" };
  }
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "OggS") {
    return { mediaType: "audio/ogg", extension: ".ogg" };
  }
  if (isMp3(data)) {
    return { mediaType: "audio/mpeg", extension: ".mp3" };
  }
  return null;
}

function isMp3(data: Buffer): boolean {
  if (data.length >= 3 && data.subarray(0, 3).toString("ascii") === "ID3") {
    return true;
  }
  return data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0;
}
