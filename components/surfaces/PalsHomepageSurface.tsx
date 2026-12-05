import type { PluginHomepageSectionProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { PalsHomepageSection } from '../NativeSlots.tsx';

export default function PalsHomepageSurface(props: PluginHomepageSectionProps) {
  return <LocaleProvider><PalsHomepageSection {...props} /></LocaleProvider>;
}
