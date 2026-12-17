import { htmlTagAttribute, transformHtmlSegments } from '@/domain/forum/htmlSegments';

export class LinuxDoCloudflareError extends Error {
  source = 'linuxdo' as const;
  reason = 'cloudflare' as const;
  verificationRequired = true as const;

  status?: number;
  retryAfterMs?: number;

  constructor(response?: Pick<Response, 'status' | 'headers'>) {
    super('linux.do 需要完成 Cloudflare 验证');
    this.status = response?.status;
    this.retryAfterMs = response ? responseRetryAfterMs(response.headers) : undefined;
  }
}

export function responseRetryAfterMs(headers: Pick<Headers, 'get'>) {
  const value = headers.get('Retry-After');
  if (!value) return undefined;
  const serverTime = Date.parse(headers.get('Date') || '');
  const delay = /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value) * 1000
    : Date.parse(value) - (Number.isFinite(serverTime) ? serverTime : Date.now());
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function hasCfMitigatedChallenge(headers: Pick<Headers, 'get'> | undefined) {
  const value = headers?.get?.('cf-mitigated') || headers?.get?.('CF-Mitigated');
  return value?.trim().toLowerCase() === 'challenge';
}

export function cloudflareChallengeDiagnostics(response: Pick<Response, 'status' | 'headers'>, body?: string) {
  const ray = response.headers.get('cf-ray');
  return {
    status: response.status,
    hasCfMitigatedChallenge: hasCfMitigatedChallenge(response.headers),
    ...(body === undefined
      ? {}
      : {
          hasCfChallengeBody:
            canContainCloudflareChallengePage(response.headers) && isCloudflareChallengeBody(body, response.status)
        }),
    retryAfterMs: responseRetryAfterMs(response.headers),
    ...(ray && /^[a-f0-9]{16,32}-[A-Z]{3}$/i.test(ray) ? { cfRay: ray } : {})
  };
}

function isCloudflareChallengeBody(body: string, status: number, embeddedTurnstile = false) {
  if (
    !/cf[_-]|challenge|验证|请稍候|正在检查|checking your browser|just a moment|attention required|enable javascript and cookies/i.test(
      body
    )
  )
    return false;
  if (/<script\b/i.test(body)) {
    let executable = false;
    let challengeScript = false;
    body = transformHtmlSegments(
      body,
      (text) => text,
      (tag) => {
        executable = false;
        if (/^<script\b/i.test(tag)) {
          const mime = htmlTagAttribute(tag, 'type')?.split(';')[0]?.trim().toLowerCase();
          executable = !mime || mime === 'module' || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(mime);
          return '';
        }
        // A verified, readable document may also contain a widget for a separate form.
        // Keep challenge forms, scripts, headers and all other page markers intact.
        if (embeddedTurnstile && /^<div\b/i.test(tag)) return tag.replace(/cf-turnstile/gi, '');
        return tag.startsWith('<!--') ? '' : tag;
      },
      (script) => {
        if (executable && /window\._cf_chl_opt|__cf_chl|cf_chl_/i.test(script)) challengeScript = true;
        return '';
      }
    );
    if (challengeScript) return true;
  }
  if (
    /<(?:form|input|div|iframe)\b[^>]*(?:id|class|name|src|action)=["'][^"']*(?:cf-turnstile|cf-browser-verification|challenge-form|challenge-running|cf_chl_|__cf_chl|challenge-error|challenges\.cloudflare\.com|\/cdn-cgi\/challenge)[^"']*["'][^>]*>/i.test(
      body
    )
  )
    return true;
  const title =
    /<title\b[^>]*>\s*(?:just a moment|checking your browser|attention required|enable javascript and cookies|请稍候|正在检查|请完成验证)[.!…\s]*<\/title>/i.test(
      body
    );
  if (!title) return false;
  return (
    (status >= 400 && status <= 599) ||
    /<h[12]\b[^>]*>\s*(?:just a moment|checking your browser|attention required|verify you are human|请稍候|正在检查|正在进行安全验证|请完成验证)[.!…\s]*<\/h[12]>/i.test(
      body
    ) ||
    /(?:needs to review the security of your connection|本网站使用安全服务|正在进行安全验证)/i.test(body)
  );
}

export function canContainCloudflareChallengePage(headers: Pick<Headers, 'get'> | undefined) {
  const contentType = headers?.get?.('content-type') || headers?.get?.('Content-Type') || '';
  return !contentType || /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType.trim());
}

export function isCloudflareChallengeResponse(
  response: Pick<Response, 'status' | 'headers'> & { bodyText?: string; embeddedTurnstile?: boolean }
) {
  if (hasCfMitigatedChallenge(response.headers)) return true;
  if (
    typeof response.bodyText === 'string' &&
    !/^\s*[{[]/.test(response.bodyText) &&
    canContainCloudflareChallengePage(response.headers)
  ) {
    return isCloudflareChallengeBody(response.bodyText, response.status, response.embeddedTurnstile);
  }
  return false;
}
