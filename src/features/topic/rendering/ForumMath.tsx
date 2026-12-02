import { useEffect, useState } from 'react';
import { Text, View, type ViewStyle } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { LRUCache } from 'lru-cache';
import type { MathJaxSvgResult } from './mathJaxSvg';

type FormulaDisplay = 'block' | 'inline';

type ForumMathProps = {
  boundarySpacing?: Pick<ViewStyle, 'marginBottom' | 'marginTop'>;
  cache?: ReturnType<typeof createTopicFormulaCache>;
  color: string;
  contentWidth: number;
  display: FormulaDisplay;
  fontScale: number;
  source: string;
};

function convertFormula(source: string, display: FormulaDisplay) {
  // Defer module evaluation, including font registration, until a formula mounts.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { renderMathJaxSvg } = require('./mathJaxSvg') as typeof import('./mathJaxSvg');
  return renderMathJaxSvg(source, display === 'block');
}

export function createTopicFormulaCache(scope: string) {
  let completed: LRUCache<string, MathJaxSvgResult> | undefined;
  const pending = new Map<string, Promise<MathJaxSvgResult>>();
  return {
    scope,
    peek: (key: string) => completed?.peek(key),
    convert(key: string, source: string, display: FormulaDisplay) {
      const current = completed?.get(key) ?? pending.get(key);
      if (current) return current;
      const conversion = convertFormula(source, display)
        .then((svg) => {
          // Bound TeX and SVG text in UTF-16 units. Oversized formulas still render in their requesting cells.
          completed ??= new LRUCache<string, MathJaxSvgResult>({
            maxSize: 1024 * 1024,
            sizeCalculation: (result, formulaKey) => formulaKey.length + result.xml.length
          });
          completed.set(key, svg);
          return svg;
        })
        .finally(() => pending.delete(key));
      pending.set(key, conversion);
      return conversion;
    }
  };
}

export function ForumMath({ boundarySpacing, cache, color, contentWidth, display, fontScale, source }: ForumMathProps) {
  const key = `${display}\0${source}`;
  const cachedSvg = cache?.peek(key);
  const [rendered, setRendered] = useState<{
    scope?: string;
    key: string;
    svg: MathJaxSvgResult;
  } | null>(() => (cachedSvg ? { scope: cache?.scope, key, svg: cachedSvg } : null));
  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => (active ? (cache?.convert(key, source, display) ?? convertFormula(source, display)) : null))
      .then((svg) => {
        if (active && svg) {
          setRendered((current) =>
            current?.svg === svg && current.key === key && current.scope === cache?.scope
              ? current
              : { scope: cache?.scope, key, svg }
          );
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [cache, display, key, source]);

  const svg = cachedSvg ?? (rendered?.key === key && rendered.scope === cache?.scope ? rendered.svg : null);
  const fontSize = Math.round((display === 'block' ? 16 : 15) * fontScale);
  if (!svg) {
    return (
      <Text
        accessibilityLabel={`公式：${source}`}
        selectable={false}
        style={[
          {
            color,
            fontSize,
            ...(display === 'block' ? { marginVertical: 8, textAlign: 'center' as const } : {})
          },
          display === 'block' ? boundarySpacing : undefined
        ]}
      >
        {source}
      </Text>
    );
  }

  const ex = fontSize / 2;
  const naturalWidth = svg.widthEx * ex;
  const scale = Math.min(1, Math.max(1, contentWidth) / naturalWidth);
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(svg.heightEx * ex * scale));
  const formula = (
    <SvgXml
      accessibilityLabel={`公式：${source}`}
      accessibilityRole="image"
      accessible
      color={color}
      height={height}
      style={
        display === 'inline'
          ? {
              marginHorizontal: 1,
              transform: [{ translateY: Math.max(0, -svg.verticalAlignEx * ex * scale) }]
            }
          : undefined
      }
      width={width}
      xml={svg.xml}
    />
  );
  return display === 'block' ? (
    <View style={[{ alignItems: 'center', alignSelf: 'stretch', marginVertical: 8 }, boundarySpacing]}>{formula}</View>
  ) : (
    formula
  );
}
