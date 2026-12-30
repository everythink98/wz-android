import { describe, expect, it } from 'vitest';
import { parseForumContentHtml } from '@/domain/forum/html';
import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { normalizeDiscourseCallouts } from './content';

describe('Discourse Callouts', () => {
  it('keeps the body after a break inside a wrapped callout marker', () => {
    const root = parseForumContentHtml('<blockquote><p><strong>[!tip]<br></strong>Body</p></blockquote>');
    normalizeDiscourseCallouts(root);
    expect(root.querySelector('.forum-callout-title')?.innerHTML).toBe('Tip');
    expect(root.querySelector('.forum-callout-content')?.innerHTML).toBe('<p>Body</p>');
  });

  it('drops empty title wrappers in one pass while keeping visible inline content on both sides of the break', () => {
    const count = 512;
    const root = parseForumContentHtml(
      '<blockquote><p>[!tip] ' +
        '<span> </span>'.repeat(count) +
        '<strong>Title</strong><br><img src="/test.png">Body</p></blockquote>'
    );
    withHtmlWorkBudget(count * 128, () => normalizeDiscourseCallouts(root), root);
    expect(root.querySelector('.forum-callout-title')?.innerHTML).toBe('<strong>Title</strong>');
    expect(root.querySelector('.forum-callout-content')?.innerHTML).toBe('<p><img src="/test.png">Body</p>');
  });
});
