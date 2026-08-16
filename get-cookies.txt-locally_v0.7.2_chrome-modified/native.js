// native.js - 增强版
// 功能：与 Native Messaging 主机通信，支持心跳保持、自动重连、并发请求队列
import { formatMap } from './modules/cookie_format.mjs';

const HOST_NAME = 'com.getcookies.local';
const RECONNECT_DELAY = 2000;       // 重连延迟（毫秒）
const HEARTBEAT_INTERVAL = 15000;   // 心跳间隔（毫秒），防止空闲断开

let port = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let isConnecting = false;           // 防止重复连接
let isConnected = false;            // 连接状态标志
let pendingRequests = [];           // 请求队列（按顺序处理）

// ========== 核心连接管理 ==========

function connect() {
  if (isConnecting || isConnected) {
    console.log('[native] Already connected or connecting, skip');
    return;
  }
  isConnecting = true;
  console.log('[native] Attempting to connect...');

  try {
    port = chrome.runtime.connectNative(HOST_NAME);
    port.onMessage.addListener(onNativeMessage);
    port.onDisconnect.addListener(onDisconnected);
    isConnected = true;
    isConnecting = false;
    console.log('[native] Connected successfully');
    startHeartbeat(); // 连接成功后启动心跳
    // 处理可能积压的请求
    processPendingRequests();
  } catch (e) {
    console.error('[native] Connect failed:', e);
    isConnecting = false;
    scheduleReconnect();
  }
}

function onDisconnected() {
  const error = chrome.runtime.lastError;
  console.warn('[native] Disconnected:', error ? error.message : 'unknown');
  isConnected = false;
  stopHeartbeat();
  port = null;
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  console.log(`[native] Scheduling reconnect in ${RECONNECT_DELAY}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_DELAY);
}

// ========== 心跳机制 ==========

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (isConnected && port) {
      // 发送一个轻量级的 ping（扩展会忽略或回复 ack）
      try {
        port.postMessage({ type: 'ping' });
      } catch (e) {
        console.warn('[native] Heartbeat send failed:', e);
        // 如果发送失败，可能连接已断，主动触发重连
        onDisconnected();
      }
    } else {
      stopHeartbeat();
    }
  }, HEARTBEAT_INTERVAL);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// ========== 消息处理 ==========

async function onNativeMessage(message) {
  console.log('[native] Received:', message);
  // 处理 ping 的回复（如果有）
  if (message.type === 'pong' || message.type === 'ack') {
    return; // 忽略心跳响应
  }

  // 业务消息处理
  if (message.type === 'getCookies') {
    const domain = message.payload?.domain || '';
    // 与 popup 的 Copy 按钮保持一致：默认 netscape 格式。
    const formatName = message.payload?.format || 'netscape';
    console.log(
      `[native] Fetching cookies for domain "${domain}" (format: ${formatName})`,
    );

    try {
      // 与 popup 的 getAllCookies 保持一致：先取非分区 cookie，
      // 再取分区（CHIPS）cookie 合并，否则会漏掉 Partitioned 属性 cookie。
      // 注意：带上 url 字段会让 Chrome 过滤掉分区 cookie，所以这里用 domain。
      const cookies = await chrome.cookies.getAll({ domain });
      const partitionedCookies = await Promise.resolve()
        .then(() => chrome.cookies.getAll({ domain, partitionKey: {} }))
        .catch(() => []);
      const allCookies = [...cookies, ...partitionedCookies];
      console.log(
        `[native] Found ${allCookies.length} cookies (${cookies.length} unpartitioned + ${partitionedCookies.length} partitioned)`,
      );

      // 与 yt-dlp 的 CookieJar.set_cookie 行为一致：按 (domain, name, path) 去重，
      // 否则同一 cookie 会在每个分区（top_frame_site_key）各出现一次。
      // 保留过期时间最晚的副本（最新鲜），会话 cookie（无过期时间）取 0 参与比较。
      const seen = new Map();
      for (const c of allCookies) {
        const key = `${c.domain}\u0000${c.path}\u0000${c.name}`;
        const existing = seen.get(key);
        const cExpiry = c.expirationDate ?? 0;
        const eExpiry = existing?.expirationDate ?? 0;
        if (!existing || cExpiry > eExpiry) {
          seen.set(key, c);
        }
      }
      const uniqueCookies = [...seen.values()];
      console.log(
        `[native] After dedup by (domain, name, path): ${uniqueCookies.length} cookies`,
      );

      // 用与 Copy 按钮相同的序列化逻辑生成剪贴板文本。
      const format = formatMap[formatName];
      if (!format) {
        throw new Error(`Invalid format: ${formatName}`);
      }
      const text = format.serializer(uniqueCookies);

      if (port && isConnected) {
        port.postMessage({
          type: 'cookiesResponse',
          payload: { format: formatName, text, cookies: uniqueCookies },
        });
      } else {
        console.error('[native] Cannot send response: port disconnected');
        // 缓存请求，等待重连后重新处理（可选）
        enqueueRequest(message);
      }
    } catch (err) {
      console.error('[native] Cookie fetch error:', err);
      if (port && isConnected) {
        port.postMessage({
          type: 'error',
          payload: err.message || 'Unknown error',
        });
      }
    }
  } else {
    console.warn('[native] Unknown message type:', message.type);
  }
}

// ========== 请求队列（可选） ==========

function enqueueRequest(message) {
  pendingRequests.push(message);
  console.log(`[native] Request queued (${pendingRequests.length} pending)`);
}

function processPendingRequests() {
  if (pendingRequests.length === 0) return;
  console.log(`[native] Processing ${pendingRequests.length} queued requests`);
  while (pendingRequests.length > 0) {
    const msg = pendingRequests.shift();
    onNativeMessage(msg); // 重新处理
  }
}

// ========== 启动连接 ==========

connect();

// 如果 Service Worker 被终止，清理资源（可选）
self.addEventListener('beforeunload', () => {
  stopHeartbeat();
  if (port) {
    try { port.disconnect(); } catch (e) {}
    port = null;
  }
});