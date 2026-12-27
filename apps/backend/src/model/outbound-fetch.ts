import {
  fallbackOutboundNetwork,
  type OutboundRequestRoute,
} from "./outbound-network.js";

/**
 * 出站请求的唯一入口（DL-209）。
 *
 * 酒馆那套之所以稳，一半原因在结构：它替换 `http(s).globalAgent`，任何新增的
 * 出站请求都自动带上代理，不存在“忘了传 agent”这种漏洞。这里用同一思路收口：
 * 全仓只允许本文件调用 `fetch`，其余模块一律走 `outboundFetch`。新增调用点若
 * 直接写 `fetch`，静态检查测试会失败。
 */
export async function outboundFetch(
  url: string,
  init: RequestInit = {},
  // 普通服务用应用的网络解析器。隔离网页读取经受检代理解析，只需提供其调度器。
  network: { resolve(target: string): Promise<Pick<OutboundRequestRoute, "dispatcher">> } = fallbackOutboundNetwork(),
  beforeDispatch?: () => void,
): Promise<Response> {
  const { dispatcher } = await network.resolve(url);
  // 计费请求在异步路由解析后、实际发送前最后核对授权。
  beforeDispatch?.();
  // undici 的 Dispatcher 与 Node 内置 fetch 的 dispatcher 类型来自不同副本，
  // 运行时接口一致，这里只做一次类型对齐。
  return fetch(url, {
    ...init,
    dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
  });
}
