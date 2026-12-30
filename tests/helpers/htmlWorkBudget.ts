import { HTMLElement, TextNode, type Node } from 'node-html-parser';

export function withHtmlWorkBudget<T>(
  budget: number,
  run: (register: (root: HTMLElement) => void) => T,
  root?: HTMLElement
): { result: T; reads: number } {
  let reads = 0;
  let registering = false;
  const known = new WeakSet<Node>();
  const arrays = new WeakMap<Node[], Node[]>();
  const originalArrays = new WeakMap<Node[], Node[]>();
  const ownDescriptors: [Node, string, PropertyDescriptor][] = [];
  const prototypeDescriptors: [string, PropertyDescriptor][] = [];
  const tick = () => {
    if (!registering && ++reads > budget) throw new Error(`HTML processing exceeded ${budget} DOM reads`);
  };
  const instrumentArray = (nodes: Node[]) => {
    const original = originalArrays.get(nodes) || nodes;
    let proxy = arrays.get(original);
    if (!proxy) {
      proxy = new Proxy(original, {
        get(target, key, receiver) {
          if (key === 'length' || (typeof key === 'string' && /^\d+$/.test(key))) tick();
          return Reflect.get(target, key, receiver);
        }
      });
      arrays.set(original, proxy);
      originalArrays.set(proxy, original);
    }
    return proxy;
  };
  const register = (root: HTMLElement) => {
    const previous = registering;
    registering = true;
    try {
      const pending: Node[] = [root];
      while (pending.length) {
        const node = pending.pop()!;
        if (known.has(node)) continue;
        known.add(node);
        if (node instanceof HTMLElement) for (const child of node.childNodes) pending.push(child);
        for (const key of ['rawTagName', 'parentNode', 'childNodes']) {
          const descriptor = Object.getOwnPropertyDescriptor(node, key);
          if (!descriptor || !('value' in descriptor)) continue;
          Object.defineProperty(node, key, {
            configurable: descriptor.configurable,
            enumerable: descriptor.enumerable,
            get() {
              tick();
              return key === 'childNodes' ? instrumentArray(descriptor.value) : descriptor.value;
            },
            set(value) {
              descriptor.value = Array.isArray(value) ? originalArrays.get(value) || value : value;
              if (key === 'childNodes') {
                for (const child of descriptor.value) if (child instanceof HTMLElement) register(child);
              }
            }
          });
          ownDescriptors.push([node, key, descriptor]);
        }
      }
    } finally {
      registering = previous;
    }
  };
  try {
    // Hidden subtrees can be removed by an attribute check before the first selector or root callback.
    for (const key of ['querySelector', 'querySelectorAll', 'getAttribute', 'hasAttribute']) {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
      if (!descriptor || typeof descriptor.value !== 'function') throw new Error(`Missing HTML method ${key}`);
      Object.defineProperty(HTMLElement.prototype, key, {
        ...descriptor,
        value(this: HTMLElement, ...args: unknown[]) {
          if (key === 'getAttribute') tick();
          else register(this);
          return Reflect.apply(descriptor.value, this, args);
        }
      });
      prototypeDescriptors.push([key, descriptor]);
    }
    if (root) register(root);
    const result = run(register);
    return { result, reads };
  } finally {
    for (const [node, key, descriptor] of ownDescriptors.reverse()) Object.defineProperty(node, key, descriptor);
    for (const [key, descriptor] of prototypeDescriptors) Object.defineProperty(HTMLElement.prototype, key, descriptor);
  }
}

export function withHtmlDecodedInputBudget<T>(budget: number, run: () => T) {
  const descriptor = Object.getOwnPropertyDescriptor(TextNode.prototype, 'text');
  if (!descriptor?.get) throw new Error('Expected the real TextNode text decoder');
  const rawDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'rawText');
  if (!rawDescriptor?.get) throw new Error('Expected the real HTMLElement text reader');
  const decode = descriptor.get;
  const readRaw = rawDescriptor.get;
  let units = 0;
  const charge = (text: string) => {
    units += text.length;
    if (units > budget) throw new Error(`HTML text processing exceeded ${budget} UTF-16 units`);
  };
  Object.defineProperty(TextNode.prototype, 'text', {
    ...descriptor,
    get(this: TextNode) {
      charge(this.rawText);
      return decode.call(this);
    }
  });
  try {
    // A subtree read can flatten every descendant again even without going through TextNode.text.
    Object.defineProperty(HTMLElement.prototype, 'rawText', {
      ...rawDescriptor,
      get(this: HTMLElement) {
        const raw = readRaw.call(this);
        charge(raw);
        return raw;
      }
    });
    return { result: run(), units };
  } finally {
    Object.defineProperty(TextNode.prototype, 'text', descriptor);
    Object.defineProperty(HTMLElement.prototype, 'rawText', rawDescriptor);
  }
}
