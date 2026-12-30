import { describe, expect, it } from 'vitest';
import { withHtmlDecodedInputBudget } from '../../../tests/helpers/htmlWorkBudget';
import { linuxDoBoostFields, linuxDoBoostFromData } from './boosts';

const boost = {
  id: 51,
  can_delete: true,
  user: { id: 7, username: 'alice', avatar_template: '/user_avatar/linux.do/alice/{size}/1.png' },
  cooked: '<p>前排 &amp; 合影 <img class="emoji emoji-custom" alt=":bili_057:" src="//cdn.ldstatic.com/emoji.png"></p>'
};

describe('LinuxDo boost data', () => {
  it('preserves authors, text and custom emoji without rendering arbitrary HTML', () => {
    expect(linuxDoBoostFromData(boost)).toMatchObject({
      id: 51,
      canDelete: true,
      user: { id: '7', username: 'alice', displayName: 'alice', source: 'linuxdo' },
      content: [{ text: '前排 & 合影 ' }, { emoji: ':bili_057:', imageUrl: 'https://cdn.ldstatic.com/emoji.png' }]
    });
    const author = linuxDoBoostFromData({
      ...boost,
      user: { username: 'alice', name: ' ', display_username: '山月' }
    })?.user;
    expect(author).toMatchObject({ username: 'alice', displayName: '山月' });
    expect(author).not.toHaveProperty('id');
    expect(
      linuxDoBoostFromData({
        ...boost,
        cooked: '<p>保留<script>discard</script><img class="emoji" alt=":bad:" src="javascript:alert(1)"></p>'
      })?.content
    ).toEqual([{ text: '保留' }, { text: ':bad:' }]);
  });

  it('keeps the first valid boost per ID even when malformed entries precede it', () => {
    const invalid = { ...boost, user: { username: ' ' } };
    const malformed = { ...boost, user: { username: '\ud800' } };
    const empty = { ...boost, cooked: '' };
    const duplicate = { ...boost, can_delete: false };
    const result = linuxDoBoostFields({
      boosts: [invalid, malformed, empty, boost, duplicate, { ...boost, id: 52 }, empty]
    });
    expect(result.boosts?.map(({ id, canDelete }) => [id, canDelete])).toEqual([
      [51, true],
      [52, true]
    ]);
  });

  it('keeps only the alt text for insecure boost images and resolves relative emoji over HTTPS', () => {
    const cooked =
      '<p><img class="emoji" alt=":heart:" src="http://example.com/heart.png">' +
      '<img class="emoji" alt=":key:" src="/images/emoji/twemoji/key.png?v=16"></p>';
    expect(linuxDoBoostFromData({ ...boost, cooked })?.content).toEqual([
      { text: ':heart:' },
      { emoji: ':key:', imageUrl: 'https://linux.do/images/emoji/twemoji/key.png?v=16' }
    ]);
  });

  it('decodes each text run once while preserving entities and whitespace', () => {
    const text = ' &amp; 合影 '.repeat(512);
    const { result } = withHtmlDecodedInputBudget(text.length, () =>
      linuxDoBoostFromData({ ...boost, cooked: `<p>${text}</p>` })
    );
    expect(result?.content).toEqual([{ text: ' & 合影 '.repeat(512) }]);
  });

  it('keeps unknown and empty collections distinct and rejects ambiguous identities', () => {
    expect(linuxDoBoostFields({})).toEqual({});
    expect(linuxDoBoostFields({ boosts: [], can_boost: false })).toEqual({ boosts: [], canBoost: false });
    expect(
      linuxDoBoostFields({ boosts: [boost, boost, { id: 0 }, { ...boost, id: 52, user: {} }], can_boost: true }).boosts
    ).toHaveLength(1);
  });
});
