import { useLocale } from './LocaleContext.tsx';
import { useId, useRef, useState, type CSSProperties, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react';
import {
  automaticAvatar, avatarColorHex, avatarEmojiChoices, avatarPalette, hexColorPattern, lensName, lenses, resolveAvatarDisplay, validateEmoji,
} from '../avatars.ts';
import type { AssistantAvatar as Avatar } from '../rpc.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, PanelTip } from './PanelUi.tsx';

const tabs = [['preset', 'lenses'], ['emoji', 'emoji']] as const;
type Tab = (typeof tabs)[number][0];

function swatchInk(source: string) {
  if (!hexColorPattern.test(source)) return 'white';
  const channels = [1, 3, 5].map(start => parseInt(source.slice(start, start + 2), 16) / 255);
  const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  return luminance > 0.179 ? 'black' : 'white';
}

export function AvatarPicker({ id, name, avatar, onChange, disabled }: {
  id: string;
  name: string;
  avatar: Avatar | null;
  onChange: Dispatch<SetStateAction<Avatar | null>>;
  disabled: boolean;
}) {
  const { locale, t } = useLocale();
  const pickerId = useId();
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const customInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<Tab>(avatar?.kind === 'emoji' ? 'emoji' : 'preset');
  const [custom, setCustom] = useState(avatar?.kind === 'emoji' ? avatar.emoji : '');
  const [emojiError, setEmojiError] = useState(false);
  const [hex, setHex] = useState<string>();

  const display = resolveAvatarDisplay(id, avatar);
  const { color } = display;
  const colorValue = hex ?? avatarColorHex(color);
  const hexError = !hexColorPattern.test(colorValue);
  const current = display.kind === 'emoji' ? display.emoji : display.lens.id;
  const choices = tab === 'preset' ? lenses.map(lens => [lens.id, lensName(lens, locale)] as const) : avatarEmojiChoices(locale);

  function switchTab(event: KeyboardEvent<HTMLButtonElement>) {
    const next = {
      Home: 'preset', End: 'emoji',
      ArrowLeft: tab === 'preset' ? 'emoji' : 'preset',
      ArrowRight: tab === 'preset' ? 'emoji' : 'preset',
    } as const;
    const value = next[event.key as keyof typeof next];
    if (value !== 'preset' && value !== 'emoji') return;
    event.preventDefault();
    setTab(value);
    tabRefs.current[value]?.focus();
  }

  function choice(value: string, choiceColor = color): Avatar {
    return tab === 'preset'
      ? { v: 1, kind: 'preset', presetId: value, color: choiceColor }
      : { v: 1, kind: 'emoji', emoji: value, color: choiceColor };
  }

  function select(value: string) {
    if (tab === 'emoji') {
      setCustom(value);
      setEmojiError(false);
    }
    onChange(current => choice(value, current?.color ?? automaticAvatar(id).color));
  }

  function randomize() {
    const candidates = choices.filter(([value]) => tab !== display.kind || current !== value);
    select(candidates[Math.floor(Math.random() * candidates.length)][0]);
  }

  function applyCustom() {
    const emoji = validateEmoji(custom);
    if (!emoji) {
      setEmojiError(true);
      customInput.current?.focus();
      return;
    }
    select(emoji);
  }

  function recolor(value: string) {
    onChange(current => ({ ...(current ?? automaticAvatar(id)), color: value }));
  }

  return (
    <fieldset disabled={disabled} className="assistants-picker bg-card border-border">
      <legend className="sr-only">{t('palAvatar')}</legend>
      <div className="assistants-proof assistants-optical">
        <div className="assistants-scope">
          <AssistantAvatar profileId={id} avatar={avatar} size={56} />
        </div>
        <div className="assistants-proof-name">
          <strong className="truncate">{name.trim() || t('newPal')}</strong>
          <small>{display.kind === 'emoji' ? t('emoji') : lensName(display.lens, locale)}{avatar === null && t('avatarAuto')}</small>
        </div>
        <div className="assistants-mini-proof">
          <AssistantAvatar profileId={id} avatar={avatar} size={28} />
          <span>28 px</span>
        </div>
      </div>
      <div className="assistants-pick-body">
        <div className="assistants-pick-top">
          <div className="assistants-tabs" role="tablist" aria-label={t('avatarType')}>
            {tabs.map(([value, label]) => (
              <button key={value} type="button" role="tab" id={`${pickerId}-${value}`}
                ref={element => { tabRefs.current[value] = element; }}
                aria-controls={`${pickerId}-choices`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
                onClick={() => setTab(value)} onKeyDown={switchTab}>{t(label)}</button>
            ))}
          </div>
          <button type="button" className="assistants-button assistants-quiet assistants-random" onClick={randomize}>
            <PanelIcon name="shuffle" />{t('randomize')}
          </button>
        </div>
        <div role="tabpanel" id={`${pickerId}-choices`} aria-labelledby={`${pickerId}-${tab}`}>
          <div className="assistants-choices">
            {choices.map(([value, label]) => (
              <PanelTip key={value} label={label}><button type="button" className="assistants-choice" aria-label={label}
                aria-pressed={tab === display.kind && current === value} onClick={() => select(value)}>
                <AssistantAvatar profileId={id} avatar={choice(value)} size={34} />
                <small className="truncate">{label}</small>
              </button></PanelTip>
            ))}
          </div>
          {tab === 'emoji' && (
            <div className="assistants-custom-emoji">
              <label className="assistants-field">
                {t('customEmoji')}
                <input ref={customInput} className="assistants-control" value={custom} autoComplete="off"
                  aria-invalid={emojiError} aria-describedby={emojiError ? `${pickerId}-emoji-error` : undefined}
                  onChange={event => { setCustom(event.target.value); setEmojiError(false); }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      applyCustom();
                    }
                  }} />
              </label>
              <button type="button" className="assistants-button" onClick={applyCustom}>{t('apply')}</button>
              {emojiError && <span className="assistants-error w-full" role="alert" id={`${pickerId}-emoji-error`}>{t('singleEmojiRequired')}</span>}
            </div>
          )}
        </div>
        <div className="assistants-palette">
          <div className="assistants-field">
            <span id={`${pickerId}-palette`}>{t('shellColor')}</span>
            <div className="assistants-swatches" role="group" aria-labelledby={`${pickerId}-palette`}>
              {avatarPalette(locale).map(([key, label, source]) => (
                <PanelTip key={key} label={`${label} · ${source}`}><button type="button" className="assistants-swatch" aria-pressed={color === key}
                  style={{ '--assistants-swatch-check': swatchInk(source) } as CSSProperties}
                  aria-label={label} onClick={() => {
                    setHex(undefined);
                    recolor(key);
                  }}>
                  <span style={{ backgroundColor: source }} />
                </button></PanelTip>
              ))}
            </div>
          </div>
          <label className="assistants-field assistants-hex-field">
            HEX
            <input className="assistants-control" value={colorValue} maxLength={7} required pattern="#[0-9a-fA-F]{6}"
              autoComplete="off" spellCheck={false} aria-invalid={hexError}
              aria-describedby={hexError ? `${pickerId}-hex-error` : undefined}
              onChange={event => {
                const value = event.target.value;
                setHex(value);
                if (hexColorPattern.test(value)) recolor(value.toUpperCase());
              }} />
          </label>
        </div>
        {hexError && <span id={`${pickerId}-hex-error`} className="assistants-error" role="alert">{t('hexColorRequired')}</span>}
        <button type="button" className="assistants-button assistants-quiet assistants-reset" onClick={() => {
          setTab('preset');
          setHex(undefined);
          setCustom('');
          setEmojiError(false);
          onChange(null);
        }}><PanelIcon name="reset" />{t('resetAvatar')}</button>
      </div>
    </fieldset>
  );
}
