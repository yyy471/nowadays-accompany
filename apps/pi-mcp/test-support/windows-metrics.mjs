// 仅在 Windows 实测中使用 Toolhelp 枚举父子关系，并在同一次采样累加当前工作集。
import koffi from "koffi";
const kernel = koffi.load("kernel32.dll");
const snapshot = kernel.func("void * __stdcall CreateToolhelp32Snapshot(uint32_t, uint32_t)");
const first = kernel.func("bool __stdcall Process32FirstW(void *, void *)");
const next = kernel.func("bool __stdcall Process32NextW(void *, void *)");
const open = kernel.func("void * __stdcall OpenProcess(uint32_t, bool, uint32_t)");
const memory = kernel.func("bool __stdcall K32GetProcessMemoryInfo(void *, void *, uint32_t)");
const close = kernel.func("bool __stdcall CloseHandle(void *)");
const times = kernel.func("bool __stdcall GetProcessTimes(void *, void *, void *, void *, void *)");
const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(void *, uint32_t)");

// Windows 可复用已退出进程的 PID，快照里的父编号也可能属于更早的进程。
// 只跟踪在父进程之后创建的子进程，退出检查始终查询当时采样的进程对象。
export function observeProcesses() {
  const samples = new Map();
  function track(pid, parent) {
    if (samples.has(pid)) return true;
    const handle = open(0x00101000, false, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return true; // 采样间隙退出或无查询权限时仍保留原先的 PID 检查。
    const data = Buffer.alloc(32);
    if (!times(handle, data, data.subarray(8), data.subarray(16), data.subarray(24))) {
      close(handle);
      return true;
    }
    const created = data.readBigUInt64LE(0);
    if (created < (samples.get(parent)?.created ?? 0n)) {
      close(handle);
      return false;
    }
    samples.set(pid, { handle, created });
    return true;
  }
  return {
    track,
    alive(pid) {
      const sample = samples.get(pid);
      if (!sample) return undefined;
      const code = wait(sample.handle, 0);
      if (code === 0) return false;
      if (code === 258) return true;
      throw new Error("PI_TEST_PROCESS_QUERY_FAILED");
    },
    sample: (root, seen) => sampleTree(root, seen, track),
    dispose() {
      for (const { handle } of samples.values()) close(handle);
      samples.clear();
    },
  };
}

function sampleTree(root, seen, track) {
  const handle = snapshot(2, 0);
  const x64 = process.arch !== "ia32";
  const entry = Buffer.alloc(x64 ? 568 : 556);
  entry.writeUInt32LE(entry.length);
  const groups = new Map();
  try {
    for (let ok = first(handle, entry); ok; ok = next(handle, entry)) {
      const parent = entry.readUInt32LE(x64 ? 32 : 24);
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(entry.readUInt32LE(8));
    }
  } finally { close(handle); }
  let total = 0;
  const pids = new Set([root]);
  for (const pid of pids) {
    seen.add(pid);
    for (const child of groups.get(pid) ?? []) {
      if (track(child, pid)) pids.add(child);
    }
    const proc = open(0x0410, false, pid);
    if (!proc) continue;
    try {
      const data = Buffer.alloc(x64 ? 72 : 40);
      if (memory(proc, data, data.length)) total += x64 ? Number(data.readBigUInt64LE(16)) : data.readUInt32LE(12);
    } finally { close(proc); }
  }
  return total;
}
