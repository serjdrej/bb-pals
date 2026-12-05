import { LocaleProvider } from '../LocaleContext.tsx';
import { PalContextBanner, PalContextCardRow, PalRowMetadata, PalThreadInfoRow } from '../NativeSlots.tsx';

export default function PalContextBannerSurface(props: { threadId: string }) {
  return <LocaleProvider><PalContextBanner {...props} /></LocaleProvider>;
}

export function PalContextCardRowSurface(props: { threadId: string }) {
  return <LocaleProvider><PalContextCardRow {...props} /></LocaleProvider>;
}

export function PalThreadInfoRowSurface(props: { threadId: string }) {
  return <LocaleProvider><PalThreadInfoRow {...props} /></LocaleProvider>;
}

export function PalRowMetadataSurface(props: Parameters<typeof PalRowMetadata>[0]) {
  return <LocaleProvider><PalRowMetadata {...props} /></LocaleProvider>;
}
