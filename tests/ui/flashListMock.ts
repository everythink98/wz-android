import type React from 'react';

type AnyProps = Record<string, any>;

type FlashListMockOptions = {
  beforeHeader?: (props: AnyProps) => React.ReactNode;
  containerComponent?: (props: AnyProps) => React.ComponentType<AnyProps>;
  containerProps?: (props: AnyProps) => AnyProps;
  getHandle?: false | ((props: AnyProps) => Record<string, unknown>);
  getItemKey?: (item: any, index: number, props: AnyProps) => React.Key;
  itemSeparator?: boolean;
  itemWrapper?: 'view' | 'fragment';
  onRender?: (props: AnyProps) => void | {
    beforeItems?: React.ReactNode;
    cells?: { index: number; item: any }[];
    containerProps?: AnyProps;
    handle?: Record<string, unknown>;
    renderCell?: (cell: { index: number; item: any; props: AnyProps; slot: number }) => React.ReactNode;
    renderItems?: boolean;
  };
  renderTarget?: 'Cell';
};

function renderOptional(ReactModule: typeof React, value: unknown): React.ReactNode {
  return typeof value === 'function'
    ? ReactModule.createElement(value as React.ComponentType)
    : (value as React.ReactNode);
}

// For fixtures reporting a settled viewport. Use the real manager when callback timing matters.
export function reportSettledViewability(props: AnyProps, event: unknown) {
  for (const pair of props.viewabilityConfigCallbackPairs ?? []) pair.onViewableItemsChanged?.(event);
  props.onViewableItemsChanged?.(event);
}

export function createFlashListMock(options: FlashListMockOptions = {}) {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  const FlashList = ReactModule.forwardRef(function MockFlashList(props: AnyProps, ref: React.ForwardedRef<unknown>) {
    const hookResult = options.onRender?.(props) ?? {};
    const handle =
      options.getHandle === false
        ? null
        : (hookResult.handle ?? options.getHandle?.(props) ?? { scrollToIndex: jest.fn(), scrollToOffset: jest.fn() });
    ReactModule.useImperativeHandle(options.getHandle === false ? null : ref, () => handle);

    const data: any[] = Array.isArray(props.data) ? props.data : [];
    const shouldRenderItems = hookResult.renderItems ?? true;
    const cells = hookResult.cells ?? data.map((item, index) => ({ index, item }));
    const Container = options.containerComponent?.(props) ?? (View as React.ComponentType<AnyProps>);
    const containerProps =
      hookResult.containerProps ??
      options.containerProps?.(props) ??
      (() => {
        const {
          data: _data,
          keyExtractor: _keyExtractor,
          renderItem: _renderItem,
          ListHeaderComponent: _header,
          ListFooterComponent: _footer,
          ListEmptyComponent: _empty,
          ...rest
        } = props;
        return rest;
      })();

    const header = renderOptional(ReactModule, props.ListHeaderComponent);
    const footer = renderOptional(ReactModule, props.ListFooterComponent);
    const empty = data.length === 0 ? renderOptional(ReactModule, props.ListEmptyComponent) : null;
    const Wrapper = options.itemWrapper === 'fragment' ? ReactModule.Fragment : (View as React.ComponentType<AnyProps>);

    const { renderCell } = hookResult;
    const renderedItems = shouldRenderItems
      ? cells.map(({ index, item }, slot) => {
          if (renderCell) return renderCell({ index, item, props, slot });
          const key = options.getItemKey
            ? options.getItemKey(item, index, props)
            : (props.keyExtractor?.(item, index) ?? String(index));
          const info = options.renderTarget ? { index, item, target: options.renderTarget } : { index, item };
          const separator =
            options.itemSeparator && props.ItemSeparatorComponent && index + 1 < data.length
              ? ReactModule.createElement(props.ItemSeparatorComponent, {
                  leadingItem: item,
                  trailingItem: data[index + 1]
                })
              : null;
          return ReactModule.createElement(Wrapper, { key }, props.renderItem?.(info), separator);
        })
      : [];

    return ReactModule.createElement(
      Container,
      containerProps,
      options.beforeHeader?.(props) ?? null,
      header,
      hookResult.beforeItems ?? null,
      ...renderedItems,
      empty,
      footer
    );
  });

  return { ...jest.requireActual<typeof import('@shopify/flash-list')>('@shopify/flash-list'), FlashList };
}
