import type { PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { TooltipProvider } from '../PanelUi.tsx';
import { PalsPanel } from '../PalsPanel.tsx';

export default function PalsPanelSurface(props: PluginNavPanelProps) {
  return <LocaleProvider><TooltipProvider delayDuration={300}><PalsPanel {...props} /></TooltipProvider></LocaleProvider>;
}
