import type { ReactElement } from 'react';
import { render } from '../render';

export async function renderStorePage(screen: ReactElement, readyText: string, options?: Parameters<typeof render>[1]) {
  const view = await render(screen, options);
  await view.findByText(readyText);
  return view;
}
