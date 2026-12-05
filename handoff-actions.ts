import type { ExperimentalPanelController } from '@get-bb/plugin-sdk/app';
import { currentHandoffInitiator, newHandoffDraft, overlayHandoff, stashHandoffDraft, takeHandoffDraft } from './handoff-store.ts';
import { assistantsThreadTabRef } from './handoff-target.ts';
import type { HandoffSource } from './rpc.ts';

export function openHandoff(source: HandoffSource, panel: ExperimentalPanelController | null,
  selectionTooLong?: true) {
  const draft = newHandoffDraft(source, {
    initiator: currentHandoffInitiator(), ...(selectionTooLong && { selectionTooLong }),
  });
  if (panel) {
    const target = stashHandoffDraft(draft);
    if (panel.openTab({ tab: assistantsThreadTabRef, target })) return;
    takeHandoffDraft(target);
  }
  overlayHandoff.open(draft);
}
