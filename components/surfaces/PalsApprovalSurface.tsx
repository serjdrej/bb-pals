import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { LocaleProvider } from '../LocaleContext.tsx';
import { ActionApprovalRenderer } from '../ActionApprovalCard.tsx';

export default function PalsApprovalSurface(props: PluginPendingInteractionProps) {
  return <LocaleProvider><ActionApprovalRenderer {...props} /></LocaleProvider>;
}
