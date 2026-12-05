import { LocaleProvider } from '../LocaleContext.tsx';
import { TooltipProvider } from '../PanelUi.tsx';
import { HandoffOverlay } from '../HandoffOverlay.tsx';

export default function PalsHandoffSurface() {
  return <LocaleProvider><TooltipProvider delayDuration={300}><HandoffOverlay /></TooltipProvider></LocaleProvider>;
}
