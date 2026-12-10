export function verticalPopupPosition(y: number, anchorHeight: number, windowHeight: number) {
  return y + anchorHeight / 2 > windowHeight / 2
    ? { bottom: Math.max(8, windowHeight - y + 4) }
    : { top: y + anchorHeight + 4 };
}
