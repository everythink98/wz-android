import { createContext, type ProviderExoticComponent, type ReactNode, useContext } from 'react';

export function createRouteRuntime<Value extends object>(providerName: string) {
  const Context = createContext<Value | null>(null);
  Context.displayName = providerName;
  const Provider: ProviderExoticComponent<{ children: ReactNode; value: Value }> = Context.Provider;

  function useRuntime() {
    const value = useContext(Context);
    if (!value) throw new Error(`${providerName} is required`);
    return value;
  }

  return { Provider, useRuntime };
}
