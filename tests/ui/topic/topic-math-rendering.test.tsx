import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { act, render, waitFor } from '../render';
import { StyleSheet } from 'react-native';
import { createTopicFormulaCache, ForumMath } from '@/features/topic/rendering/ForumMath';
import type { MathJaxSvgResult } from '@/features/topic/rendering/mathJaxSvg';

const mockRenderMathJaxSvg = jest.fn<(source: string, display: boolean) => Promise<MathJaxSvgResult>>();

jest.mock('@/features/topic/rendering/mathJaxSvg', () => ({
  renderMathJaxSvg: (...args: [string, boolean]) => mockRenderMathJaxSvg(...args)
}));

jest.mock('react-native-svg', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    SvgXml: (props: Record<string, unknown>) =>
      ReactModule.createElement(NativeView, { ...props, testID: 'forum-math-svg' })
  };
});

const svgResult: MathJaxSvgResult = {
  heightEx: 10,
  verticalAlignEx: -0.2,
  viewBox: '0 -750 4000 1000',
  widthEx: 100,
  xml: '<svg viewBox="0 -750 4000 1000"><path /></svg>'
};

describe('Topic formula rendering', () => {
  it('shows readable TeX while loading and scales a block SVG to content width', async () => {
    let resolve!: (result: MathJaxSvgResult) => void;
    mockRenderMathJaxSvg.mockReturnValueOnce(new Promise((next) => (resolve = next)));
    const view = await render(
      <ForumMath
        boundarySpacing={{ marginTop: 0 }}
        color="#102030"
        contentWidth={300}
        display="block"
        fontScale={1}
        source="x^2"
      />
    );

    expect(StyleSheet.flatten(view.getByText('x^2').props.style)).toMatchObject({ marginTop: 0, marginVertical: 8 });
    expect(view.getByLabelText('公式：x^2')).toBeTruthy();
    await act(async () => resolve(svgResult));

    const svg = await waitFor(() => view.getByTestId('forum-math-svg'));
    expect(svg.props).toMatchObject({
      accessibilityLabel: '公式：x^2',
      color: '#102030',
      height: 30,
      width: 300,
      xml: svgResult.xml
    });
    expect(StyleSheet.flatten(svg.parent?.props.style)).toMatchObject({ marginTop: 0, marginVertical: 8 });
  });

  it('keeps raw TeX when conversion fails', async () => {
    mockRenderMathJaxSvg.mockRejectedValueOnce(new Error('bad TeX'));
    const view = await render(
      <ForumMath color="#102030" contentWidth={300} display="inline" fontScale={1} source={'\\bad'} />
    );

    await waitFor(() => expect(mockRenderMathJaxSvg).toHaveBeenCalledWith('\\bad', false));
    expect(view.getByText('\\bad').props.selectable).toBe(false);
    expect(view.queryByTestId('forum-math-svg')).toBeNull();
  });

  it('converts matching formulas once across visible and recycled rows, then reflows the SVG at the new width', async () => {
    const cache = createTopicFormulaCache('reader/topic-a');
    const props = {
      cache,
      color: '#102030',
      contentWidth: 300,
      display: 'block' as const,
      fontScale: 1,
      source: 'x^2'
    };
    let finish!: (value: MathJaxSvgResult) => void;
    mockRenderMathJaxSvg.mockClear().mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const view = await render(
      <>
        <ForumMath {...props} />
        <ForumMath {...props} />
      </>
    );
    await act(async () => finish(svgResult));
    await waitFor(() => expect(view.getAllByTestId('forum-math-svg')).toHaveLength(2));
    expect(mockRenderMathJaxSvg).toHaveBeenCalledTimes(1);
    await view.unmount();

    const recycled = await render(<ForumMath {...props} contentWidth={180} />);
    expect(recycled.getByTestId('forum-math-svg').props).toMatchObject({ width: 180, xml: svgResult.xml });
    expect(mockRenderMathJaxSvg).toHaveBeenCalledTimes(1);
  });

  it('separates topic sessions and inline layout, and renders oversized SVGs without retaining them', async () => {
    const props = { color: '#102030', contentWidth: 300, fontScale: 1, source: 'y+1' };
    const first = createTopicFormulaCache('reader/topic-a');
    const other = createTopicFormulaCache('reader/topic-b');
    const large = { ...svgResult, xml: 'x'.repeat(1024 * 1024 + 1) };
    mockRenderMathJaxSvg
      .mockClear()
      .mockResolvedValueOnce(svgResult)
      .mockResolvedValueOnce(svgResult)
      .mockResolvedValueOnce(large)
      .mockResolvedValueOnce(svgResult);
    const view = await render(<ForumMath {...props} cache={first} display="block" />);
    await waitFor(() => expect(view.getByTestId('forum-math-svg').props.xml).toBe(svgResult.xml));
    await view.rerender(<ForumMath {...props} cache={first} display="inline" />);
    await waitFor(() => expect(view.getByTestId('forum-math-svg').props.xml).toBe(svgResult.xml));
    await view.rerender(<ForumMath {...props} cache={other} display="inline" />);
    await waitFor(() => expect(view.getByTestId('forum-math-svg').props.xml?.length).toBe(large.xml.length));
    await view.unmount();
    const recycled = await render(<ForumMath {...props} cache={other} display="inline" />);
    await waitFor(() => expect(recycled.getByTestId('forum-math-svg').props.xml).toBe(svgResult.xml));
    expect(mockRenderMathJaxSvg.mock.calls).toEqual([
      ['y+1', true],
      ['y+1', false],
      ['y+1', false],
      ['y+1', false]
    ]);
  });

  it('ignores a conversion that completes after the formula changes', async () => {
    let resolveOld!: (result: MathJaxSvgResult) => void;
    mockRenderMathJaxSvg.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)));
    const props = { color: '#102030', contentWidth: 300, display: 'inline' as const, fontScale: 1 };
    const view = await render(<ForumMath {...props} source="old" />);
    mockRenderMathJaxSvg.mockResolvedValueOnce({ ...svgResult, xml: '<svg>new</svg>' });
    await view.rerender(<ForumMath {...props} source="new" />);
    await waitFor(() => expect(view.getByTestId('forum-math-svg').props.xml).toBe('<svg>new</svg>'));
    await act(async () => resolveOld(svgResult));
    expect(view.getByTestId('forum-math-svg').props.xml).toBe('<svg>new</svg>');
    await view.unmount();
  });
});
