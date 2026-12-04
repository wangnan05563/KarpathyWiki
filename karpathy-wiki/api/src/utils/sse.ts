import type { FastifyReply, FastifyRequest } from 'fastify';

// SSE 响应头：防代理缓冲 + 保持连接
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

// 初始化 SSE 流：写入响应头
export function setupSSE(reply: FastifyReply): void {
  reply.raw.writeHead(200, SSE_HEADERS);
}

// 发送 SSE 事件：event + data 双行格式
// 注意：本函数不检查流状态，调用方需自行确认流未销毁。
// 推荐使用 createSSESender 获得自动防护
export function sendSSE(reply: FastifyReply, event: string, data: unknown): void {
  reply.raw.write(`event: ${event}\n`);
  reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
}

// T02930：在途 SSE 流的登记表。停服时先向客户端补一个终止事件再 end，
// 让浏览器/前端拿到「流正常结束」而不是进程退出时的 ECONNRESET。
// 为什么放在模块级而不是路由参数：13 处 SSE 路由共用 createSSESender，
// 单点登记才能在 shutdown 时一次收尾，不必给每条路由加关闭钩子。
const activeStreamClosers = new Set<(reason: string) => void>();

export function activeSSECount(): number {
  return activeStreamClosers.size;
}

// 结束所有在途 SSE 流，返回被收尾的流数量
export function closeAllSSEStreams(reason = 'server-shutdown'): number {
  const closers = [...activeStreamClosers];
  activeStreamClosers.clear();
  for (const close of closers) {
    try {
      close(reason);
    } catch {
      // 单个流写失败不影响其余流收尾
    }
  }
  return closers.length;
}

export interface SSESenderOptions {
  // 心跳间隔（ms）。0/缺省表示不发心跳（保持既有行为）。
  // T03438：编译链路单次 LLM 调用可能数分钟无事件，中间代理会按空闲超时切断连接，
  // 客户端拿到「干净结束」却没有任何终止事件，于是进度页永久停在当前计数。
  // 已接线：query / compile 等长连接路由显式传 15s（短请求路由无需心跳）。
  heartbeatMs?: number;
}

// M5：SSE 连接上限。每条流都要占据一个 socket + 一个未结束的 Promise 链，
// 无上限时前端异常（页面崩溃、网络中断未触发 close）会慢慢耗尽内存与句柄。
// 默认 200 足够个人/小团队；可用 WIKI_SSE_MAX 覆盖。
const SSE_MAX_ACTIVE = (() => {
  const raw = Number(process.env.WIKI_SSE_MAX);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 200;
})();

// SSE 安全写入工厂：返回 send 函数与 aborted 检查器
// 为什么需要：客户端 abort 后 reply.raw 被销毁，继续 write/end 会抛 ERR_STREAM_DESTROYED，
// 被 Fastify 作为未捕获异常处理为 HTTP 500，污染日志并误导排障。
// 为什么监听 reply.raw 而非 request.raw：request.raw（请求可读流）在有 body 的请求
// （如 multipart upload）中，body 读取完毕即触发 close，并不代表客户端断开；
// reply.raw（响应可写流）的 close 才是客户端断开连接的真实信号。
export function createSSESender(
  reply: FastifyReply,
  request: FastifyRequest,
  options: SSESenderOptions = {},
) {
  // 超出连接上限：直接结束响应并返回「已中止」的 sender。
  // 为什么不在路由层拦：SSE 路由有 13 处，逐处加检查必然漏；这里是与所有路由的交汇点。
  // 为什么只 end 不返回 429：调用方已写过 200 响应头（setupSSE），此时改状态码会抛错；
  //   客户端看到流立即关闭后会自己重试，效果等价于「拒绝」。
  if (activeStreamClosers.size >= SSE_MAX_ACTIVE) {
    reply.log.warn({ active: activeStreamClosers.size, limit: SSE_MAX_ACTIVE }, 'SSE 连接数达到上限，拒绝新流');
    try { reply.raw.end(); } catch { /* 流已销毁 */ }
    return { send: (_event: string, _data: unknown) => false, isAborted: () => true, safeEnd: () => { /* 已结束 */ } };
  }
  let aborted = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const stopHeartbeat = (): void => {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };
  // 注释行（`: ping`）不是 SSE 事件：没有 event:/data: 前缀，前端解析器会当成空事件跳过，
  // 只用于维持连接活跃并给客户端提供「服务端仍在运行」的存活信号。
  const sendComment = (text: string): void => {
    if (aborted || reply.raw.destroyed || reply.raw.writableEnded) return;
    try {
      reply.raw.write(`: ${text}\n\n`);
    } catch {
      aborted = true;
    }
  };
  const heartbeatMs = options.heartbeatMs ?? 0;
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => sendComment('ping'), heartbeatMs);
    // 不阻止进程退出：心跳只是连接级保活，不应成为 event loop 的强引用
    heartbeatTimer.unref?.();
  }
  const send = (event: string, data: unknown): boolean => {
    if (aborted || reply.raw.destroyed || reply.raw.writableEnded) return false;
    try {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      // 写入失败（流已关闭/销毁），标记 aborted 避免后续重试
      aborted = true;
      return false;
    }
  };
  const isAborted = () => aborted;
  // 安全结束流：检查流状态避免重复 end 或对已销毁流 end 抛错
  const safeEnd = (): void => {
    stopHeartbeat();
    if (reply.raw.writableEnded || reply.raw.destroyed) return;
    try {
      reply.raw.end();
    } catch {
      // 流已销毁，忽略
    }
  };
  // T02930：停服收尾。先补一个终结事件告知客户端「是服务端主动关的」，
  // 再置 aborted 让上游迭代器尽快退出（不再发起 LLM 调用/写 Vault）。
  const closeForShutdown = (reason: string): void => {
    if (!aborted && !reply.raw.writableEnded && !reply.raw.destroyed) {
      send('server-shutdown', { reason });
    }
    aborted = true;
    safeEnd();
  };
  activeStreamClosers.add(closeForShutdown);
  // 客户端断开（前端 abort / 网络中断 / 切换菜单触发 onBeforeUnmount）时触发
  reply.raw.on('close', () => {
    aborted = true;
    stopHeartbeat();
    activeStreamClosers.delete(closeForShutdown);
  });
  return { send, isAborted, safeEnd };
}
