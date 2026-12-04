import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

// 异步 zlib：压缩是纯 CPU 工作，同步版本（gzipSync/brotliCompressSync）会把事件循环
// 阻塞 10–30ms/大响应——946KB 的 /api/files/pages 在 50 并发下会把所有请求串行化。
// 异步版本跑在 libuv 线程池里，主线程只做 I/O 编排（与 M1 的「CPU 不占主线程」目标一致）。
const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);
const deflateAsync = promisify(zlib.deflate);

// 压缩并发上限：异步 zlib 与 fs / 登录 PBKDF2 共享 libuv 线程池（启动脚本设为 16）。
// 不设上限时，并发大响应会占满线程池导致读文件排队；留 4 个并发压缩（≈4 核）即可跑满 CPU。
const MAX_CONCURRENT_COMPRESSIONS = 4;
let activeCompressions = 0;
const compressionWaiters: Array<() => void> = [];

async function withCompressionSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeCompressions >= MAX_CONCURRENT_COMPRESSIONS) {
    await new Promise<void>((resolve) => compressionWaiters.push(resolve));
  }
  activeCompressions++;
  try {
    return await task();
  } finally {
    activeCompressions--;
    compressionWaiters.shift()?.();
  }
}

/**
 * 响应压缩钩子（异步 zlib，非流式）。
 *
 * 对「已序列化的完整 payload」一次性压缩，不用流式管线：
 *   本项目 API 响应最大约 1MB（/api/files/pages 946KB），一次性异步压缩成本可控，
 *   且能彻底避开 @fastify/compress v7 在 Windows 上间歇产出空压缩体的问题。
 *
 * 历史教训（本次修复的根因）：
 *   1) 此前本模块被判定为「Fastify 的 onSend 钩子会导致响应挂起」，并因此默认禁用压缩
 *      （线上所有大响应明文传输）。复现实验（Fastify 4.29.1 + Node 24）表明：挂起的真正原因是
 *      **钩子被写成了同步函数**——Fastify 只认「第 4 个参数回调」或「async 函数」两种签名，
 *      同步返回 payload 会被当作"永不调用 done"而无限等待。
 *   2) 改回 async 后又踩到第二个坑：项目大量 handler 用 `return void reply.send(...)`
 *      （void 丢弃返回值 ≡ 不 return），wrapThenable 会为 async handler 补发 send(undefined)。
 *      异步压缩让首次 send 迟迟未完成，补发的空响应先写出 200/Content-Length:0，
 *      真实响应随后写头即 ERR_HTTP_HEADERS_SENT（处理见下方 onRequest 守卫）。
 *   保留 WIKI_ENABLE_COMPRESSION=0 作为应急关闭开关（关闭即回到明文传输，不改变接口语义）。
 */

// 仅压缩文本类响应；静态二进制（图片/字体）交给浏览器缓存，不在此压缩。
const COMPRESSIBLE_RE =
  /^(application\/(json|javascript|xml|csv|ld\+json)|text\/(html|plain|css|xml|calendar)|image\/svg\+xml)/i;

type Encoding = 'br' | 'gzip' | 'deflate';

export function registerCompression(
  app: FastifyInstance,
  opts: { threshold?: number } = {},
): void {
  // 默认开启；WIKI_ENABLE_COMPRESSION=0 时显式关闭（应急回滚开关）
  const disabled = process.env.WIKI_ENABLE_COMPRESSION === '0';
  if (disabled) {
    console.warn('[compression] 已通过 WIKI_ENABLE_COMPRESSION=0 显式禁用');
    return;
  }

  const threshold = opts.threshold ?? 1024;

  const compressOnSend = async (request: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> => { // NOSONAR - 认知复杂度：压缩逻辑含多种编码/类型分支
    // 已被压缩（或显式 identity）则跳过
    const existing = reply.getHeader('Content-Encoding');
    if (existing && existing !== 'identity') return payload;

    // 跳过流（如 fastifyStatic 的 sendFile 与更新包下载代理），避免破坏流式响应
    if (payload && typeof (payload as { pipe?: unknown }).pipe === 'function') {
      return payload;
    }

    if (payload == null) return payload;

    // 先按 Content-Type 排除非文本响应：既省掉对大 Buffer/对象的无谓序列化，
    // 也避免把二进制载荷（如更新包代理流）误当 JSON 处理。
    const ct = (reply.getHeader('content-type') as string) ?? 'application/json';
    if (!COMPRESSIBLE_RE.test(ct)) return payload;

    // 依据 Accept-Encoding 选择编码（br > gzip > deflate，与浏览器偏好一致）
    const accept = (request.headers['accept-encoding'] ?? '');
    let encoding: Encoding | null = null;
    if (accept.includes('br')) encoding = 'br';
    else if (accept.includes('gzip')) encoding = 'gzip';
    else if (accept.includes('deflate')) encoding = 'deflate';
    if (!encoding) return payload;

    // 解析为字节
    let buf: Buffer;
    if (typeof payload === 'string') buf = Buffer.from(payload, 'utf8');
    else if (Buffer.isBuffer(payload)) buf = payload;
    else buf = Buffer.from(JSON.stringify(payload));

    if (buf.length < threshold) return payload;

    let compressed: Buffer;
    try {
      compressed = await withCompressionSlot(() => {
        if (encoding === 'br') return brotliAsync(buf);
        if (encoding === 'gzip') return gzipAsync(buf);
        return deflateAsync(buf);
      });
    } catch {
      // 压缩失败则回退为原始体，绝不让响应损坏
      return payload;
    }

    reply.header('Content-Encoding', encoding);
    // Vary 头，避免中间缓存误命中未压缩副本
    const vary = reply.getHeader('Vary');
    if (typeof vary === 'string' && !vary.includes('accept-encoding')) {
      reply.header('Vary', `${vary}, accept-encoding`);
    } else if (vary === undefined) {
      reply.header('Vary', 'accept-encoding');
    }
    // 返回 Buffer，Fastify 会自动设置正确的 Content-Length
    return compressed;
  };

  // Fastify 4 兼容层：async handler 里 reply.send() 之后不 return（本项目主流写法
  // `return void reply.send(...)` 中的 void 等价于不 return），wrapThenable 会用
  // 「reply.sent === false && raw.headersSent === false」判定「响应还没发出」，
  // 并在 handler resolve 后补发一次 reply.send(undefined)。
  // 同步钩子下首次 send 已写完（writableEnded=true），补发被跳过；但本模块的异步压缩
  // 让首次 send 悬在 zlib 上，补发的空响应会先完成并写出 200/Content-Length:0，
  // 真实响应随后写头即 ERR_HTTP_HEADERS_SENT（search/files 等大响应路由必现，
  // 客户端还会收到 0 字节）。这里只拦「同一 reply 的第二次 send(undefined)」，
  // 不改任何业务语义，也避免逐个改动全项目 400+ 处 `return void reply.send(...)`。
  app.addHook('onRequest', async (_request, reply) => {
    const send = reply.send.bind(reply);
    let started = false;
    reply.send = ((payload?: unknown) => {
      if (started && payload === undefined) return reply;
      started = true;
      return send(payload);
    }) as typeof reply.send;
  });

  // 全局 onSend（Fastify 官方支持的挂载方式）。
  // 静态资源（sendFile）与 SSE（直接写 reply.raw）不经过 reply.send，
  // 天然不会被本钩子影响；更新包代理流由钩子内的 pipe 检查跳过。
  app.addHook('onSend', compressOnSend);
}
