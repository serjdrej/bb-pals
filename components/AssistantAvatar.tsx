import { useId } from 'react';
import { lensFinish, resolveAvatarDisplay, type Lens } from '../avatars.ts';
import type { AssistantAvatar as Avatar } from '../rpc.ts';

export function LensPortrait({ lens, color, size = 28 }: {
  lens: Lens
  color: string
  size?: number
}) {
  const reactId = useId()
  const prefix = 'bb-lens-' + Array.from(reactId, ch => ch.codePointAt(0)!.toString(16)).join('-')
  const bodyId = prefix + '-shell'
  const glassId = prefix + '-glass'
  const { base, hi, shade } = lensFinish(color)
  const [x, y, width, height, radius] = lens.visor

  return (
    <svg className="shrink-0" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={bodyId} x1="0%" y1="0%" x2="42%" y2="100%">
          <stop stopColor={hi} /><stop offset=".36" stopColor={base} />
          <stop offset=".68" stopColor={base} /><stop offset="1" stopColor={shade} />
        </linearGradient>
        <radialGradient id={glassId} cx=".34" cy=".25" r=".84">
          <stop stopColor="#FFFFFF" /><stop offset=".54" stopColor="#CFF5FA" />
          <stop offset="1" stopColor="#72ACB9" />
        </radialGradient>
      </defs>
      <g strokeLinejoin="round">
        <path d={lens.shell} transform="translate(0 1.5)" fill={shade}
          stroke="var(--assistants-lens-edge)" strokeWidth="2.8" />
        <path d={lens.shell} fill={'url(#' + bodyId + ')'}
          stroke="var(--assistants-lens-edge)" strokeWidth="1.5" />
        <path d={lens.facet} fill={shade} opacity=".67" />
        <path d={lens.glint} fill="none" stroke={hi} strokeWidth="2.8" strokeLinecap="round" />
        <rect x={x} y={y} width={width} height={height} rx={radius}
          fill="#111E28" stroke={shade} strokeWidth="2" />
        {lens.mark && <path d={lens.mark} fill="none" stroke="#A4D4D9"
          strokeWidth="2.6" strokeLinecap="round" />}
        <g className="assistants-lens-glass">
          {lens.eyes.map(([cx, cy, r]) => (
            <g key={cx}>
              <circle cx={cx} cy={cy} r={r + 1.3} fill="#47616F" />
              <circle cx={cx} cy={cy} r={r} fill={'url(#' + glassId + ')'} />
              {size > 34 && <circle cx={cx - r * .29} cy={cy - r * .32} r="1.3" fill="white" />}
            </g>
          ))}
        </g>
      </g>
    </svg>
  )
}

export function AssistantAvatar({ profileId, avatar, size = 28 }: {
  profileId: string;
  avatar: Avatar | null;
  size?: number;
}) {
  const display = resolveAvatarDisplay(profileId, avatar);
  if (display.kind === 'preset') {
    return <LensPortrait lens={display.lens} color={display.color} size={size} />;
  }
  const { base, hi, shade } = lensFinish(display.color);
  return (
    <span aria-hidden="true" className="inline-grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <span
        className="grid size-[85%] place-items-center overflow-hidden rounded-[29%]"
        style={{
          backgroundColor: base,
          border: '1.4px solid var(--assistants-lens-edge)',
          boxShadow: `inset 0 2px 0 ${hi}, inset 0 -2px 0 ${shade}`,
          font: `${size * .55}px/1 "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`,
        }}
      >
        {display.emoji}
      </span>
    </span>
  );
}
