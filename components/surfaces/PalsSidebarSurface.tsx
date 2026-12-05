import type { PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { TooltipProvider } from '../PanelUi.tsx';
import { PalsSidebar } from '../PalsSidebar.tsx';

export default function PalsSidebarSurface(props: PluginNavPanelProps) {
  return <LocaleProvider><TooltipProvider delayDuration={300}><PalsSidebar {...props} /></TooltipProvider></LocaleProvider>;
}
