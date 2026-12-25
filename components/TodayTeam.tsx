import { useLocale } from './LocaleContext.tsx';
import { pluralKey } from '../i18n.ts';
import type { CSSProperties } from 'react';
import { experimental_useSidebarThreads, useBbNavigate } from '@get-bb/plugin-sdk/app';
import { avatarColorHex, resolveAvatarDisplay } from '../avatars.ts';
import type { AssistantProfile, AttentionCounts, AttentionSummary, TodaySnapshot } from '../rpc.ts';
import { inboxPath, rootAttention, routinePath, routineTime, type profileStatus } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, PanelLink, StatusGlyph } from './PanelUi.tsx';

type TeamProps = {
  profiles: AssistantProfile[];
  statusOf(profile: AssistantProfile): ReturnType<typeof profileStatus>;
  attention?: AttentionSummary;
  onOpen(path: string): void;
  onAssistantInbox(id: string): void;
};

const workStates = {
  starting: 'starting', working: 'working', waiting_input: 'waitingForReply',
  waiting_approval: 'waitingForApproval', uncertain: 'startUnconfirmed',
} as const;

const waves = Array.from({ length: 34 }, (_, i) => {
  const y = i * 5 - 50;
  return <path key={i} d={`M-20 ${y+95} C100 ${y-70+i},165 ${y-18},280 ${y+9+i} S470 ${y+70-i},660 ${y+6+i}`} />;
});

export function TodayTeam({ profiles, statusOf, attention, onOpen, onAssistantInbox, data, pulse }: TeamProps & {
  data: TodaySnapshot; pulse: boolean;
}) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const { projects } = experimental_useSidebarThreads();
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const active = profiles.filter(profile => !profile.archived).map(p => {
    const att = attention?.byAssistant[p.id];
    const chatAtt = rootAttention(att, locale);
    const chatTone: 'warning' | 'unread' | undefined = chatAtt && (chatAtt.tone === 'warning' ? 'warning' : 'unread');
    return { p, att, chatTone, st: statusOf(p) };
  });
  const archive = profiles.filter(profile => profile.archived);
  const visible = new Set(active.map(({ p }) => p.id));
  const levels = new Map(data.team.map(row => [row.assistantId, row.effectiveLevel]));
  const approvals = new Set(data.approvals.map(row => row.threadId));
  const waiting = new Set(data.approvals.map(row => row.assistantId));
  const work = data.activeWork.filter(row => !row.threadId || !approvals.has(row.threadId));
  function status(profile: AssistantProfile, st: ReturnType<typeof profileStatus>, chatTone?: 'warning' | 'unread') {
    const jobs = work.filter(row => row.assistantId === profile.id);
    return <div className="today-status">
      {waiting.has(profile.id) && <span className="today-wait">{t('waitingForApproval')}</span>}
      {jobs.map(row => row.threadId
        ? <button type="button" key={row.requestId} title={t(workStates[row.status])} onClick={() => navigate.toThread(row.threadId!)}>
            {row.level && row.level + ' · '}{row.title} ↗</button>
        : <span key={row.requestId}>{t(workStates[row.status])} · {row.title}</span>)}
      {chatTone && <span className="today-chat-badge">{t(chatTone === 'warning' ? 'todayChatWaiting' : 'todayUnreadReply')}</span>}
      {st.indicator !== 'none' ? <span className="today-root-status"><StatusGlyph status={st} />{st.label}</span> :
        !jobs.length && !waiting.has(profile.id) && <span>{st.label}</span>}
    </div>;
  }
  function link(path: string, label: string, icon: 'gear' | 'reset' | 'chat', text = false) {
    return <PanelLink subPath={path} onNavigate={() => onOpen(path)} aria-label={label} title={label}
      className={text ? 'today-chat' : 'today-icon'}><PanelIcon name={icon} />{text && t('openChat')}</PanelLink>;
  }
  function shortcuts(p: AssistantProfile, att?: AttentionCounts) {
    const inboxLabel = att && t('palInbox', { name: p.name }) + t('openCountSuffix', { count: att.open });
    return <span className="today-shortcuts">
      {att && att.open > 0 && <PanelLink subPath={inboxPath('open', p.id)} onNavigate={() => onAssistantInbox(p.id)}
        className="today-inbox-count" data-urgent={att.urgent > 0} aria-label={inboxLabel} title={inboxLabel}>
        <PanelIcon name="inbox" size={13} />{att.open > 99 ? '99+' : att.open}
      </PanelLink>}
      {att && att.suggestedMemory > 0 && <PanelLink subPath={p.id + '/memory'} onNavigate={() => onOpen(p.id + '/memory')}
        className="today-neutral-chip" title={t('memorySuggestionsCount', { count: att.suggestedMemory })}
        aria-label={t('memorySuggestionsCount', { count: att.suggestedMemory })}>
        <PanelIcon name="draft" size={11} />{att.suggestedMemory}</PanelLink>}
      {att && att.routineSeeds > 0 && <PanelLink subPath={p.id + '/routines'} onNavigate={() => onOpen(p.id + '/routines')}
        className="today-neutral-chip" title={t(pluralKey(locale, att.routineSeeds, { one: 'routineSeedsCountOne', few: 'routineSeedsCountFew', many: 'routineSeedsCountMany' }), { count: att.routineSeeds })}
        aria-label={t(pluralKey(locale, att.routineSeeds, { one: 'routineSeedsCountOne', few: 'routineSeedsCountFew', many: 'routineSeedsCountMany' }), { count: att.routineSeeds })}>
        <PanelIcon name="reset" size={11} />{att.routineSeeds}</PanelLink>}
      {link(p.id + '/routines', t('palRoutineLink', { name: p.name }), 'reset')}
      {link(p.id + '/edit', t('palSettingsLink', { name: p.name }), 'gear')}</span>;
  }
  function avatar(p: AssistantProfile, size: number) {
    return <span className="today-avatar"><AssistantAvatar profileId={p.id} avatar={p.avatar} size={size} /></span>;
  }
  function level(p: AssistantProfile) {
    return <span className="today-level">{levels.get(p.id) ?? '—'}</span>;
  }
  function metadata(p: AssistantProfile) {
    const projectId = p.preferences.projectId ?? p.rootProjectId;
    const project = projectId ? projectNames.get(projectId) : undefined;
    const model = p.preferences.model?.model;
    const next = data.upcomingRoutines.find(row => row.assistantId === p.id);
    const parts = [project, model].filter(Boolean);
    if (!parts.length && !next) return null;
    return <p className="today-meta" title={[...parts, next ? routineTime(next, data.asOf, locale) : undefined].filter(Boolean).join(' · ')}>
      {parts.length > 0 && <span className="truncate">{parts.join(' · ')}</span>}
      {next && <PanelLink subPath={routinePath(p.id, next.routineId)} data-today-origin={'team:' + next.routineId}
        onNavigate={() => onOpen(routinePath(p.id, next.routineId))}>{routineTime(next, data.asOf, locale)}</PanelLink>}
    </p>;
  }
  return <>
    {pulse && active.length > 0 ? <table className="today-table">
      <thead><tr>{[t('nameAndStatus'), t('level'), t('nextRun'), t('actionsColumn')].map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{active.map(({ p, att, chatTone, st }) => {
        const next = data.upcomingRoutines.find(row => row.assistantId === p.id);
        return <tr key={p.id} data-attention={chatTone}><td><div className="today-person"><PanelLink subPath={p.id} aria-label={t('palChatLink', { name: p.name })} onNavigate={() => onOpen(p.id)}>{avatar(p, 42)}</PanelLink><div>
          <PanelLink subPath={p.id} onNavigate={() => onOpen(p.id)} className="today-person-link"><strong>{p.name}</strong></PanelLink>
          {status(p, st, chatTone)}</div></div></td><td>{level(p)}</td>
          <td>{next ? <PanelLink subPath={routinePath(p.id, next.routineId)} data-today-origin={'team:' + next.routineId}
            onNavigate={() => onOpen(routinePath(p.id, next.routineId))}>
            {routineTime(next, data.asOf, locale)}<small>{next.name}</small></PanelLink> : '—'}</td>
          <td>{link(p.id, t('palChatLink', { name: p.name }), 'chat')}{shortcuts(p, att)}</td></tr>;
      })}</tbody></table> : <div className="today-cards" data-dense={active.length > 6}>{active.map(({ p, att, chatTone, st }) =>
        <article key={p.id} data-attention={chatTone} style={{ '--pal-color': avatarColorHex(resolveAvatarDisplay(p.id, p.avatar).color) } as CSSProperties}>
          <PanelLink className="today-portrait" subPath={p.id} aria-label={t('palChatLink', { name: p.name })} onNavigate={() => onOpen(p.id)}><svg aria-hidden="true" className="today-waves" viewBox="0 0 620 124" preserveAspectRatio="none">{waves}</svg>
            {avatar(p, 56)}{level(p)}</PanelLink>
          <div className="today-bio"><div className="today-name"><h3><PanelLink subPath={p.id} onNavigate={() => onOpen(p.id)}>{p.name}</PanelLink></h3>{shortcuts(p, att)}</div>
            {metadata(p)}
            <div className="today-card-base">{status(p, st, chatTone)}{link(p.id, t('palChatLink', { name: p.name }), 'chat', true)}</div></div>
        </article>)}</div>}
    {work.filter(row => !visible.has(row.assistantId)).map(row => <p key={row.requestId}>
      {row.assistantName} · {row.title} · {t(workStates[row.status])} {row.threadId &&
        <button type="button" onClick={() => navigate.toThread(row.threadId!)}>{t('openThreadArrow')}</button>}</p>)}
    {archive.length > 0 && <details className="today-archive"><summary>{t('archiveWithCount', { count: archive.length })}</summary>
      {archive.map(p => <PanelLink key={p.id} subPath={p.id} onNavigate={() => onOpen(p.id)}>{p.name}</PanelLink>)}</details>}
  </>;
}
