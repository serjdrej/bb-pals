import type { ExperimentalThreadTabProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { TooltipProvider } from '../PanelUi.tsx';
import { AssistantsThreadTab } from '../AssistantsThreadTab.tsx';

export default function PalsThreadTabSurface(props: ExperimentalThreadTabProps) {
  return <LocaleProvider><TooltipProvider delayDuration={300}><AssistantsThreadTab {...props} /></TooltipProvider></LocaleProvider>;
}
