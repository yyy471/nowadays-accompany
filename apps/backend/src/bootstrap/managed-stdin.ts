import type { Readable } from "node:stream";

/** 托管管道每字节一条状态，A 离开、H 在席。未收到状态前保持未知，EOF 仍表示宿主退出。 */
export function watchManagedStdin(input: Readable, onClosed: () => void) {
  let away: boolean | undefined;
  function update(chunk: Buffer) {
    // 管道可能合并多次写入，只取最后一个有效字节，不累积输入内容。
    const lastAway = chunk.lastIndexOf("A");
    const lastHere = chunk.lastIndexOf("H");
    if (lastAway !== lastHere) away = lastAway > lastHere;
  }
  function stop() {
    input.off("data", update);
    input.off("end", closed);
    input.off("error", closed);
    input.off("close", closed);
    input.pause();
  }
  function closed() {
    stop();
    onClosed();
  }

  if (input.readableEnded || input.destroyed) onClosed();
  else {
    input.once("end", closed);
    input.once("error", closed);
    input.once("close", closed);
    input.on("data", update);
    input.resume();
  }
  return { desktopAway: () => away, stop };
}
