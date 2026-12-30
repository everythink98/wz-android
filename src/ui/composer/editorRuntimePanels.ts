import type { ComposerToolbarState } from './structuredComposerBridge';

type Builder = ComposerToolbarState['builder'];
type PanelRequest = Readonly<{ target: Exclude<Builder, null>; generation: number }>;
export type PanelSnapshot = Readonly<{ builder: Builder; pending?: PanelRequest }>;

export function createEditorRuntimePanels(publish: (next: PanelSnapshot) => void) {
  let snapshot: PanelSnapshot = { builder: null };
  function update(builder: Builder, pending?: PanelRequest) {
    if (snapshot.builder === builder && snapshot.pending === pending) return;
    snapshot = { builder, pending };
    publish(snapshot);
  }
  return {
    get snapshot() {
      return snapshot;
    },
    begin(target: Exclude<Builder, null>, generation: number) {
      if (snapshot.pending) return;
      const request = { target, generation };
      update(snapshot.builder, request);
      return request;
    },
    settle(request: PanelRequest, generation: number, show: boolean) {
      if (snapshot.pending !== request || request.generation !== generation) return false;
      update(show ? request.target : snapshot.builder);
      return true;
    },
    cancelPending: () => update(snapshot.builder),
    close: () => update(null)
  };
}
