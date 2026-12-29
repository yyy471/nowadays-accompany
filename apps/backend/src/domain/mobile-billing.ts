import { AppError } from "./errors.js";

// 每个执行只接受一次派发。失败也消费资格，只有用户确认重试才会创建新执行。
export function reserveMobileDispatch(insertOnce: () => boolean) {
  if (!insertOnce())
    throw new AppError(409, "MOBILE_DISPATCH_ALREADY_STARTED", "本次请求已经派发，请查询回复状态");
}
