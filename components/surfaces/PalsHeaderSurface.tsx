import type { PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { TooltipProvider } from '../PanelUi.tsx';
import { PalsHeaderContent, PalsHeaderTitle } from '../PalsHeader.tsx';

export default function PalsHeaderTitleSurface(props: PluginNavPanelProps) {
  return <LocaleProvider><PalsHeaderTitle {...props} /></LocaleProvider>;
}

export function PalsHeaderContentSurface(props: PluginNavPanelProps) {
  return <LocaleProvider><TooltipProvider delayDuration={300}><PalsHeaderContent {...props} /></TooltipProvider></LocaleProvider>;
}
