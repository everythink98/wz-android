import { describe, expect, it } from 'vitest';
import { createConversationAutoScrollController } from './conversationAutoScroll';

describe('conversation auto scroll', () => {
  it('follows initial async content growth until the user takes control', () => {
    const controller = createConversationAutoScrollController();

    expect(controller.requestFollow('')).toBeNull();
    expect(controller.requestFollow('message-1')?.()).toBe(true);
    expect(controller.requestFollow('message-1')?.()).toBe(true);
    expect(controller.requestFollow('message-1:message-2')?.()).toBe(true);

    controller.userScrolled();

    expect(controller.requestFollow('message-1')).toBeNull();
    expect(controller.requestFollow('message-1:message-2')).toBeNull();
    expect(controller.requestFollow('')).toBeNull();
  });

  it('resumes following near the bottom and stops when scrolling away again', () => {
    const controller = createConversationAutoScrollController();

    controller.userScrolled();
    controller.viewportChanged(81);
    expect(controller.requestFollow('message-1')).toBeNull();

    controller.viewportChanged(80);
    expect(controller.requestFollow('message-1:message-2')?.()).toBe(true);

    controller.viewportChanged(120);
    expect(controller.requestFollow('message-1:message-2:message-3')).toBeNull();

    controller.viewportChanged(0);
    expect(controller.requestFollow('message-1:message-2:message-3')?.()).toBe(true);
    expect(controller.requestFollow('')).toBeNull();

    controller.userScrolled();
    expect(controller.requestFollow('message-1:message-2:message-3:message-4')).toBeNull();
  });
});
