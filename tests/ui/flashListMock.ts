import type React from 'react';

type AnyProps = Record<string, any>;

export type FlashListHooksMode = 'none' | 'state' | 'actual' | 'actual-context-layout' | 'actual-state';

export type FlashListMockOptions = {
  afterFooter?: (props: AnyProps) => React.ReactNode;
  beforeHeader?: (props: AnyProps) => React.ReactNode;
  beforeItems?: (props: AnyProps) => React.ReactNode;
  containerComponent?: (props: AnyProps) => React.ComponentType<AnyProps>;
  containerProps?: (props: AnyProps) => AnyProps;
  emptyBeforeItems?: boolean;
  extraExports?: Record<string, unknown>;
  getHandle?: false | ((props: AnyProps) => Record<string, unknown>);
  getItemKey?: (item: any, index: number, props: AnyProps) => React.Key;
  hooks?: FlashListHooksMode;
  includeFlashList?: boolean;
  includeMappingHelper?: boolean | ((...args: any[]) => string);
  includeRefreshControl?: boolean;
  itemSeparator?: boolean;
  itemWrapper?: 'view' | 'fragment';
  onRender?: (props: AnyProps) => void | {
    beforeHeader?: React.ReactNode;
    beforeItems?: React.ReactNode;
    cells?: { index: number; item: any }[];
    containerProps?: AnyProps;
    handle?: Record<string, unknown>;
    renderCell?: (cell: { index: number; item: any; props: AnyProps; slot: number }) => React.ReactNode;
    renderItems?: boolean;
  };
  renderCell?: (cell: { index: number; item: any; props: AnyProps; slot: number }) => React.ReactNode;
  renderItems?: boolean;
  renderList?: (props: AnyProps, ref: React.ForwardedRef<unknown>) => React.ReactNode;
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
  const exportsObj: Record<string, unknown> = {};

  if (options.hooks === 'state') {
    exportsObj.useFlashListContext = () => null;
    exportsObj.useLayoutState = (initialValue: unknown) => ReactModule.useState(initialValue);
    exportsObj.useRecyclingState = (initialValue: unknown) => ReactModule.useState(initialValue);
  } else if (
    options.hooks === 'actual' ||
    options.hooks === 'actual-context-layout' ||
    options.hooks === 'actual-state'
  ) {
    if (options.hooks !== 'actual-state') {
      const { useFlashListContext } = jest.requireActual<
        typeof import('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider')
      >('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider');
      exportsObj.useFlashListContext = useFlashListContext;
    }
    const { useLayoutState } = jest.requireActual<
      typeof import('@shopify/flash-list/dist/recyclerview/hooks/useLayoutState')
    >('@shopify/flash-list/dist/recyclerview/hooks/useLayoutState');
    exportsObj.useLayoutState = useLayoutState;
    if (options.hooks !== 'actual-context-layout') {
      const { useRecyclingState } = jest.requireActual<
        typeof import('@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState')
      >('@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState');
      exportsObj.useRecyclingState = useRecyclingState;
    }
  }

  if (options.includeMappingHelper !== false) {
    const getMappingKey =
      typeof options.includeMappingHelper === 'function'
        ? options.includeMappingHelper
        : (key: string | number) => String(key);
    exportsObj.useMappingHelper = () => ({ getMappingKey });
  }

  if (options.includeFlashList !== false) {
    exportsObj.FlashList = ReactModule.forwardRef(function MockFlashList(
      props: AnyProps,
      ref: React.ForwardedRef<unknown>
    ) {
      if (options.renderList) return options.renderList(props, ref);

      const hookResult = options.onRender?.(props) ?? {};
      const handle =
        options.getHandle === false
          ? null
          : (hookResult.handle ??
            options.getHandle?.(props) ?? { scrollToIndex: jest.fn(), scrollToOffset: jest.fn() });
      ReactModule.useImperativeHandle(options.getHandle === false ? null : ref, () => handle);

      const data: any[] = Array.isArray(props.data) ? props.data : [];
      const shouldRenderItems = hookResult.renderItems ?? options.renderItems ?? true;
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
      const Wrapper =
        options.itemWrapper === 'fragment' ? ReactModule.Fragment : (View as React.ComponentType<AnyProps>);

      const renderCell = hookResult.renderCell ?? options.renderCell;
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
        hookResult.beforeHeader ?? options.beforeHeader?.(props) ?? null,
        header,
        options.includeRefreshControl ? props.refreshControl : null,
        options.emptyBeforeItems ? empty : null,
        hookResult.beforeItems ?? options.beforeItems?.(props) ?? null,
        ...renderedItems,
        options.emptyBeforeItems ? null : empty,
        footer,
        options.afterFooter?.(props) ?? null
      );
    });
  }

  return { ...exportsObj, ...options.extraExports };
}

export function createDepAwareRecyclingState(ReactModule: typeof React) {
  return <T>(initialState: T | (() => T), dependencies: React.DependencyList) => {
    const value = ReactModule.useRef<T | undefined>(undefined);
    ReactModule.useMemo(() => {
      value.current = typeof initialState === 'function' ? (initialState as () => T)() : initialState;
    }, dependencies);
    const [, forceRender] = ReactModule.useState(0);
    const setState = ReactModule.useCallback((nextState: T | ((current: T) => T)) => {
      value.current = typeof nextState === 'function' ? (nextState as (current: T) => T)(value.current!) : nextState;
      forceRender((revision) => revision + 1);
    }, []);
    return [value.current!, setState] as const;
  };
}
