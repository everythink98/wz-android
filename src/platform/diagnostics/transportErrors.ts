// Only these native error codes may reach the exported log or the UI.
export const transportErrorStages = new Map([
  ['CONNECT_FAILED', '建立连接'],
  ['PROXY_IO', '代理连接'],
  ['PROXY_PROTOCOL', '代理协议'],
  ['PROXY_REJECTED', '代理拒绝'],
  ['TLS_ALPN', 'TLS 协议协商'],
  ['TLS_ECH_UNSUPPORTED', 'ECH 协商'],
  ['TLS_READ', 'TLS 读取'],
  ['TLS_WRITE', 'TLS 写入'],
  ['TLS_HANDSHAKE', 'TLS 握手'],
  ['TLS_CERTIFICATE', '证书校验'],
  ['TLS_HOSTNAME', '证书域名校验'],
  ['TLS_ECH_CONFIG', 'ECH 配置'],
  ['ECH_REJECTED', 'ECH 协商'],
  ['ECH_REPEAT_REJECTION', 'ECH 协商'],
  ['TIMEOUT', '网络请求'],
  ['BUSY', '连接排队']
]);
