import { describe, expect, it, vi } from 'vitest';
import { transformHtmlSegments } from './htmlSegments';
import { stripHtml } from './text';

describe('plain forum text', () => {
  it('copies reply text and code without decoding entities completed across elements', () => {
    const html =
      '<p>Reply &lt;r&gt; &amp;lt;r&amp;gt; &amp;#32; &am<span>p;nbsp;</span></p>' +
      '<pre><code>reply &amp;lt;r&amp;gt;\n&am<span>p;#32;</span></code></pre>';

    expect(stripHtml(html)).toBe('Reply <r> &lt;r&gt; &#32; &amp;nbsp;\nreply &lt;r&gt;\n&amp;#32;');
  });

  it('decodes text and image labels once while retaining literal markup', () => {
    expect(
      stripHtml('<p>&lt;x&gt; &amp;lt;x&amp;gt; &amp;amp; &#128512;</p><img alt="&amp;lt;y&amp;gt; &amp;#32;">')
    ).toBe('<x> &lt;x&gt; &amp; 😀\n&lt;y&gt; &#32;');
  });

  it('keeps table, sticker, terminal, ignored content and preformatted whitespace rules', () => {
    expect(
      stripHtml(
        '<script>hidden &amp;</script><style>hidden</style><!-- hidden -->' +
          '<table><tr><td>A</td><td>B</td></tr><tr><td>C<br>D</td></tr></table>' +
          '<p><forum-video-sticker><img alt="[sticker]" src="sticker.png"></forum-video-sticker></p>' +
          '<forum-terminal-report><forum-terminal-tab><pre>first\n\n  second &amp;lt;x&amp;gt;</pre></forum-terminal-tab></forum-terminal-report>'
      )
    ).toBe('AB\nC\nD\n[sticker]\nfirst\n\n  second &lt;x&gt;');
  });

  it('keeps wide columns and literal preformatted lines but folds whitespace around ordinary breaks', () => {
    const gap = ' '.repeat(16_384);
    const columns = `host${gap}status`;
    const html =
      `<P>${columns} \t<BR />\f \n\n\v next</P>` +
      `<PRE class="log">${columns}\n\n  &amp; done</PRE>\t<IMG title="result">&lt;end&gt;`;
    expect(stripHtml(html)).toBe(`${columns}\nnext\n${columns}\n\n  & done\nresult <end>`);
    expect(stripHtml(html, { imageLabels: false })).toBe(`${columns}\nnext\n${columns}\n\n  & done\n<end>`);
  });

  it('retains spaceless comparisons, quotes, and subsequent real tags in copied body text', () => {
    expect(stripHtml("x<y, 'inline <b>keep</b>' <i>end</i>")).toBe("x<y, 'inline keep' end");
    expect(stripHtml("x<y 'inline <b>keep</b>' <i>end</i>")).toBe("x<y 'inline keep' end");
    expect(stripHtml('x<y and z<b>keep</b>')).toBe('x<y and zkeep');
    expect(stripHtml("a</b, 'inline <b>keep</b>'")).toBe("a</b, 'inline keep'");
  });

  it('handles consecutive incomplete tags and long body text in linear scan work', () => {
    const incompleteTags = '<a '.repeat(4_000) + '<b>keep</b>';
    expect(stripHtml(incompleteTags)).toBe('<a '.repeat(4_000) + 'keep');

    const unclosedComments = '<!--'.repeat(4_000) + '<b>keep</b>';
    const dualPhaseIncomplete = '<a ' + "a=\"f='<b c='k='x\" d=' e=\"' ".repeat(2_000) + '<b>keep</b>';
    const searches = vi.spyOn(String.prototype, 'indexOf');
    try {
      const plain = stripHtml(unclosedComments);
      const scanned = transformHtmlSegments(
        dualPhaseIncomplete,
        (segment) => segment,
        (tag) => (tag === '<b>' || tag === '</b>' ? '' : tag)
      );
      const needles = searches.mock.calls.map(([needle]) => needle);
      expect(plain).toBe('<!--'.repeat(4_000) + 'keep');
      expect(scanned).toBe(dualPhaseIncomplete.replace('<b>keep</b>', 'keep'));
      // A missing terminator must not trigger a new suffix search at each '<!--'.
      expect(needles.filter((needle) => needle === '-->').length).toBeLessThan(10);
      expect(needles.filter((needle) => needle === '"' || needle === "'").length).toBeLessThanOrEqual(20_000);
    } finally {
      searches.mockRestore();
    }

    const longBody = Array.from(
      { length: 2_000 },
      (_, index) => `<p><a title="i > ${index}">line ${index}</a> <!-- don't > ${index} --></p>`
    ).join('');
    const expectedLong = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join('\n');
    expect(stripHtml(longBody)).toBe(expectedLong);
  });
});
