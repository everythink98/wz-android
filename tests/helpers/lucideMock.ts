export function createNullLucideIcons() {
  const cache = new Map<string, () => null>();
  return new Proxy(
    { __esModule: true },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'default') return undefined;
        let icon = cache.get(prop);
        if (!icon) {
          icon = () => null;
          Object.defineProperty(icon, 'name', { value: prop });
          cache.set(prop, icon);
        }
        return icon;
      }
    }
  );
}
