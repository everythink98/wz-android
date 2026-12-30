import jsTokens from 'js-tokens';
import { elementText, forumNodeText, parseInteractiveHtml, walkHtmlElements } from '@/domain/forum/html';
import { isYaohuoLoginFormHtml } from '@/domain/session/yaohuoLogin';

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

function hasChallengePage(
  response: Pick<Response, 'status' | 'headers'>,
  body?: string,
  embeddedTurnstile?: boolean,
  url?: string
) {
  return (
    typeof body === 'string' &&
    !/^\s*[{[]/.test(body) &&
    canContainCloudflareChallengePage(response.headers) &&
    isCloudflareChallengeBody(body, response.status, embeddedTurnstile, url)
  );
}

export function cloudflareChallengeDiagnostics(
  response: Pick<Response, 'status' | 'headers'>,
  body?: string,
  embeddedTurnstile?: boolean
) {
  const byHeader = hasCfMitigatedChallenge(response.headers);
  const byBody = hasChallengePage(response, body, embeddedTurnstile);
  if (!byHeader && !byBody) return;
  const ray = response.headers.get('cf-ray');
  return {
    status: response.status,
    hasCfMitigatedChallenge: byHeader,
    ...(body === undefined ? {} : { hasCfChallengeBody: byBody }),
    retryAfterMs: responseRetryAfterMs(response.headers),
    ...(ray && /^[a-f0-9]{16,32}-[A-Z]{3}$/i.test(ray) ? { cfRay: ray } : {})
  };
}

export type CloudflareChallengeEvidence = NonNullable<ReturnType<typeof cloudflareChallengeDiagnostics>>;

const challengeMarkers = new Set([
  'cf-browser-verification',
  'challenge-form',
  'challenge-stage',
  'challenge-running',
  'cf-challenge-running',
  'challenge-error',
  'cf-challenge-error'
]);

function isChallengeParameter(name: string) {
  return name.startsWith('cf_chl_') || name.startsWith('__cf_chl');
}

function hasChallengeScript(source: string) {
  if (!/cf_chl/i.test(source)) return false;
  // Only executable identifiers count. A comment, example string or regex can
  // contain the same marker without running any challenge code.
  for (const token of jsTokens(source)) {
    if (token.type !== 'IdentifierName') continue;
    const name = token.value.toLowerCase();
    if (name === '_cf_chl_opt' || isChallengeParameter(name)) return true;
  }
  return false;
}

function hasChallengeDestination(value: string | undefined) {
  if (!value) return false;
  try {
    const url = new URL(value, 'https://forum.invalid');
    return (
      url.hostname === 'challenges.cloudflare.com' ||
      url.pathname === '/cdn-cgi/challenge' ||
      url.pathname.startsWith('/cdn-cgi/challenge-platform/') ||
      [...url.searchParams.keys()].some(isChallengeParameter)
    );
  } catch {
    return false;
  }
}

function isCloudflareChallengeBody(body: string, status: number, embeddedTurnstile?: boolean, url?: string) {
  if (
    !/cf[_-]|challenge|&#|验证|请稍候|正在检查|checking your browser|just a moment|attention required|enable javascript and cookies/i.test(
      body
    )
  )
    return false;
  const document = parseInteractiveHtml(body);
  const embedded = embeddedTurnstile ?? isYaohuoLoginFormHtml(document, url);
  const excluded = new Set<ReturnType<typeof parseInteractiveHtml>>();
  let title = false;
  let heading = false;
  let challenge = false;
  walkHtmlElements(document, (node, tag) => {
    if (tag === 'template' || tag === 'textarea' || tag === 'noscript' || tag === 'style') {
      excluded.add(node);
      return false;
    }
    if (tag === 'script') {
      excluded.add(node);
      const mime = node.getAttribute('type')?.split(';')[0]?.trim().toLowerCase();
      const executable = !mime || mime === 'module' || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(mime);
      challenge = executable && hasChallengeScript(node.rawText);
    } else if (tag === 'title') {
      title ||=
        /^(?:just a moment|checking your browser|attention required|enable javascript and cookies|请稍候|正在检查|请完成验证)[.!…\s]*$/i.test(
          elementText(node)
        );
      return false;
    } else if (tag === 'h1' || tag === 'h2') {
      heading ||=
        /^(?:just a moment|checking your browser|attention required|verify you are human|请稍候|正在检查|正在进行安全验证|请完成验证)[.!…\s]*$/i.test(
          elementText(node)
        );
    } else if (tag === 'form' || tag === 'input' || tag === 'div' || tag === 'iframe') {
      const tokens = [
        node.getAttribute('id'),
        node.getAttribute('name'),
        ...(node.getAttribute('class')?.split(/\s+/) ?? [])
      ];
      challenge =
        tokens.some((value) => {
          if (!value) return false;
          const name = value.toLowerCase();
          return (
            challengeMarkers.has(name) ||
            isChallengeParameter(name) ||
            (!embedded && (name === 'cf-turnstile' || name === 'cf-turnstile-response'))
          );
        }) || hasChallengeDestination(node.getAttribute(tag === 'form' ? 'action' : 'src'));
    }
    if (challenge) return 'stop';
  });
  if (challenge || !title) return challenge;
  return (
    (status >= 400 && status <= 599) ||
    heading ||
    /(?:needs to review the security of your connection|本网站使用安全服务|正在进行安全验证)/i.test(
      forumNodeText(document, excluded)
    )
  );
}

export function canContainCloudflareChallengePage(headers: Pick<Headers, 'get'> | undefined) {
  const contentType = headers?.get?.('content-type') || headers?.get?.('Content-Type') || '';
  return !contentType || /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType.trim());
}

export function isCloudflareChallengeResponse(
  response: Pick<Response, 'status' | 'headers'> & { url?: string; bodyText?: string; embeddedTurnstile?: boolean }
) {
  return (
    hasCfMitigatedChallenge(response.headers) ||
    hasChallengePage(response, response.bodyText, response.embeddedTurnstile, response.url)
  );
}
