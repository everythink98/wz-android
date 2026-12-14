import { parse, type HTMLElement } from 'node-html-parser';
import { elementText } from '@/domain/forum/html';
import { parseForumUserLink } from '@/domain/forum/links';
import type { DiscourseLevelRequirement } from '@/domain/forum/discourseLevel';
import { LINUXDO_BASE_URL } from './protocol';

import { LINUXDO_CONNECT_HOME } from '@/domain/forum/sourceUrls';
export { LINUXDO_CONNECT_HOME };

export class ConnectLevelError extends Error {}

function incompleteCard(): never {
  throw new ConnectLevelError('Connect 等级要求不完整，请重试等级。');
}

function siteCount(text: string | undefined) {
  if (!text || !/^(?:\d+|\d{1,3}(?:[,，]\d{3})+)$/.test(text)) return undefined;
  const value = Number(text.replace(/[,，]/g, ''));
  return Number.isSafeInteger(value) ? value : undefined;
}

function siteStatus(node: HTMLElement | null) {
  const met = node?.classList.contains('met');
  const unmet = node?.classList.contains('unmet');
  if (met === unmet) incompleteCard();
  return met === true;
}

function cssCount(node: HTMLElement, property: '--val' | '--max') {
  const style = node.getAttribute('style') ?? '';
  return siteCount(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([0-9]+)\\s*(?:;|$)`).exec(style)?.[1]);
}

function numberPair(text: string) {
  const parts = text.split('/');
  if (parts.length !== 2) incompleteCard();
  return { current: siteCount(parts[0].trim()), required: siteCount(parts[1].trim()) };
}

function requirement(
  label: string,
  current: number | undefined,
  required: number | undefined,
  met: boolean,
  direction: DiscourseLevelRequirement['direction']
): DiscourseLevelRequirement {
  if (!label || current === undefined || required === undefined || (required === 0 && direction === 'minimum')) {
    incompleteCard();
  }
  return {
    key: `connect:${label}`,
    label,
    current,
    required,
    met,
    direction,
    ratio: required > 0 ? Math.min(current / required, 1) : current > 0 ? 1 : 0,
    displayCurrent: String(current),
    displayRequired: required > 0 ? String(required) : met ? '已通过' : '需为 0'
  };
}

function readRing(item: HTMLElement) {
  const circle = item.querySelector('.tl3-ring-circle');
  if (!circle) incompleteCard();
  const visible = circle.querySelector('.tl3-ring-value');
  const { current, required } = visible
    ? numberPair(elementText(visible))
    : { current: cssCount(circle, '--val'), required: cssCount(circle, '--max') };
  return requirement(
    elementText(item.querySelector('.tl3-ring-label')),
    current,
    required,
    siteStatus(circle),
    'minimum'
  );
}

function readBar(item: HTMLElement) {
  const numbers = item.querySelector('.tl3-bar-nums');
  const met = siteStatus(item.querySelector('.tl3-bar-fill'));
  if ((numbers?.classList.contains('met') || numbers?.classList.contains('unmet')) && siteStatus(numbers) !== met) {
    incompleteCard();
  }
  const { current, required } = numberPair(elementText(numbers));
  return requirement(elementText(item.querySelector('.tl3-bar-label')), current, required, met, 'minimum');
}

function readQuota(item: HTMLElement) {
  const { current, required } = numberPair(elementText(item.querySelector('.tl3-quota-nums')));
  if (!required) incompleteCard();
  return requirement(
    elementText(item.querySelector('.tl3-quota-label')),
    current,
    required,
    siteStatus(item),
    'maximum'
  );
}

function readVeto(item: HTMLElement) {
  const met = siteStatus(item);
  const face = item.querySelector(met ? '.tl3-veto-front' : '.tl3-veto-back');
  return requirement(
    elementText(face?.querySelector('.tl3-veto-label')),
    siteCount(elementText(face?.querySelector('.tl3-veto-value'))),
    0,
    met,
    'maximum'
  );
}

const conditionGroups = [
  { selector: '.tl3-ring', parse: readRing },
  { selector: '.tl3-bar-item', parse: readBar },
  { selector: '.tl3-quota-card', parse: readQuota },
  { selector: '.tl3-veto-item', parse: readVeto }
];

function sameForumAccount(card: HTMLElement, username: string) {
  if (
    !card.hasAttribute('itemscope') ||
    !card.getAttribute('itemtype')?.split(/\s+/).includes('https://schema.org/Person')
  ) {
    return false;
  }
  const owners = card
    .querySelectorAll('a[itemprop~="sameAs"][href], link[itemprop~="sameAs"][href]')
    .filter((link) => link.closest('[itemscope]') === card)
    .flatMap((link) => {
      const href = link.getAttribute('href');
      if (!href) return [];
      try {
        const url = new URL(href, LINUXDO_CONNECT_HOME);
        if (url.origin !== LINUXDO_BASE_URL || url.username || url.password) return [];
        const user = parseForumUserLink(url.href);
        return user?.username ? [user.username.toLowerCase()] : [];
      } catch {
        return [];
      }
    });
  if (owners.some((owner) => owner !== username.toLowerCase())) {
    throw new ConnectLevelError('Connect 与论坛账号资料不一致，请重试等级。');
  }
  return owners.length > 0;
}

function parseConnectMenuMeta(text: string): { username?: string; level?: string } {
  const withUsername = /^@([^\s·/@?#]+)\s*·\s*信任级别\s*(\d+)$/.exec(text);
  if (withUsername) {
    return { username: withUsername[1], level: withUsername[2] };
  }
  const levelOnly = /^信任级别\s*(\d+)$/.exec(text);
  if (levelOnly) {
    return { level: levelOnly[1] };
  }
  return {};
}

export function parseLinuxDoConnectProgress(html: string, forum: { username: string; currentLevel: number }) {
  const document = parse(html);
  const menus = document.querySelectorAll('#userMenuDropdown .user-menu-info');
  const menu = menus[0];
  const { username: menuUsername, level } = parseConnectMenuMeta(elementText(menu?.children[1]));
  if (menus.length !== 1 || !elementText(menu?.children[0]) || level === undefined) {
    throw new ConnectLevelError('Connect 当前登录会话不可用，请重试等级。');
  }
  if (menuUsername && (!forum.username.trim() || menuUsername.toLowerCase() !== forum.username.toLowerCase())) {
    throw new ConnectLevelError('Connect 与论坛账号资料不一致，请重试等级。');
  }
  if (Number(level) !== forum.currentLevel) {
    throw new ConnectLevelError('Connect 与论坛等级不一致，请重试等级。');
  }
  const headings = document
    .querySelectorAll('div.card .card-header h2')
    .filter((node) => /^信任级别\s*3\s*的要求$/.test(elementText(node)));
  const heading = headings[0];
  const card = heading?.closest('div.card');
  if (headings.length !== 1 || !card) incompleteCard();
  const cardSameAccount = sameForumAccount(card, forum.username);
  const sameAccount = Boolean(menuUsername) || cardSameAccount;
  const aggregate = elementText(heading.closest('.card-header')?.querySelector('.badge'));
  if (aggregate !== '已达到' && aggregate !== '未达到') incompleteCard();
  const requirements = conditionGroups.flatMap(({ selector, parse: parseCondition }) => {
    const items = card.querySelectorAll(selector).filter((item) => item.closest('div.card') === card);
    if (!items.length) incompleteCard();
    return items.map(parseCondition);
  });
  const achievedCount = requirements.filter((item) => item.met).length;
  if (
    new Set(requirements.map((item) => item.key)).size !== requirements.length ||
    (aggregate === '已达到') !== (achievedCount === requirements.length)
  ) {
    incompleteCard();
  }
  return { requirements, achievedCount, sameAccount };
}
