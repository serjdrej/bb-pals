import { createContext, useContext, type ComponentProps, type ReactNode } from 'react';
import { experimental_VoiceInputTextarea as HostVoiceInputTextarea } from '@get-bb/plugin-sdk/app';

const VoiceInputActiveContext = createContext<(active: boolean) => void>(() => {});

export function VoiceInputGuardProvider({ onActiveChange, children }: {
  onActiveChange(active: boolean): void;
  children: ReactNode;
}) {
  return <VoiceInputActiveContext.Provider value={onActiveChange}>{children}</VoiceInputActiveContext.Provider>;
}

type VoiceInputProps = ComponentProps<typeof HostVoiceInputTextarea>;

export function VoiceInputTextarea(props: VoiceInputProps) {
  const notify = useContext(VoiceInputActiveContext);
  return <HostVoiceInputTextarea {...props} onVoiceInputActiveChange={active => {
    props.onVoiceInputActiveChange?.(active);
    notify(active);
  }} />;
}
