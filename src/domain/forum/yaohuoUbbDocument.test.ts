import { describe, expect, it } from 'vitest';
import { joinYaohuoLines, splitYaohuoLines, yaohuoMediaUrl, yaohuoUbbAtoms } from './yaohuoUbbDocument';

describe('妖火 UBB 文本', () => {
  it.each(['', '\n', '\r', '\r\n', '\r\n\t  \r正文\n\n', 'A\rB\nC\r\n', '\ud800\t \r\n\udfff', '[foo] [/foo]\rA'])(
    'preserves all code units of %j',
    (raw) => {
      const { lines, breaks } = splitYaohuoLines(raw);
      expect(breaks.length).toBe(lines.length - 1);
      expect(joinYaohuoLines(lines, breaks)).toBe(raw);
    }
  );

  it('retains both line breaks when the line between lone CR and LF becomes empty', () => {
    const { lines, breaks } = splitYaohuoLines('A\rX\nB');
    lines[1] = '';
    const raw = joinYaohuoLines(lines, breaks);
    expect(raw).toBe('A\r\r\nB');
    expect(splitYaohuoLines(raw).lines).toEqual(lines);
  });

  it('only recognizes single-line valid media and mentions outside protected text', () => {
    const image = '[IMG]/NetCSS/Emoji/face.gif[/IMG]';
    const video = '[movie]https://example.invalid/a.mp4|https://example.invalid/cover.png[/movie]';
    const mention = '[url=/bbs/userinfo.aspx?touserid=12]@用户[/url]';
    const raw = [
      '前' + image + '后' + mention,
      video,
      '[code=js]' + video + '[/CODE]',
      '[md]\r\n' + image + '\n[/md]',
      '[img]javascript:alert(1)[/img]',
      '[img]//example.invalid/x.png[/img]',
      '[img]/a/%2e%2e/b.gif[/img]',
      '[img]\n/a.gif[/img]',
      '[movie]https://example.invalid/v|[/movie]',
      '[movie]https://a.invalid/v|https://a.invalid/p|x[/movie]',
      '[movie]https://a.invalid/v|https://a.invalid/p|[/movie]',
      '[url=/bbs/userinfo.aspx?touserid=0]@无效[/url]',
      '[img]',
      '[code]' + mention
    ].join('\r');
    expect(yaohuoUbbAtoms(raw).map(({ kind, raw }) => [kind, raw])).toEqual([
      ['image', image],
      ['mention', mention],
      ['video', video]
    ]);
  });

  it('retains IPv6 authorities and escapes brackets and separators in UBB media paths', () => {
    const src = yaohuoMediaUrl('https://[2001:db8::1]:8043/a[b]|c?x=[y]#z[0]');
    expect(src).toBe('https://[2001:db8::1]:8043/a%5Bb%5D%7Cc?x=%5By%5D#z%5B0%5D');
    const poster = 'https://[::1]/cover.png';
    const raw = '[img]' + src + '[/img][movie]' + src + '|' + poster + '[/movie]';
    expect(yaohuoUbbAtoms(raw)).toMatchObject([
      { kind: 'image', src },
      { kind: 'video', src, poster }
    ]);
  });
});
