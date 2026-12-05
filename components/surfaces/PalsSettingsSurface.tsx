import type { PluginSettingsSectionProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { PalsSettingsSection } from '../NativeSlots.tsx';

export default function PalsSettingsSurface(props: PluginSettingsSectionProps) {
  return <LocaleProvider><PalsSettingsSection {...props} /></LocaleProvider>;
}
