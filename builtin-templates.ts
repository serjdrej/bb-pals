import { assistantTemplate, type AssistantTemplate, type RoutineSeed } from './rpc.ts';

type Builtin = Extract<AssistantTemplate, { source: 'builtin' }>;
type MemoryEntry = [key: string, title: string, body: string];

function define(slug: string, preset: string, color: string, details: Pick<Builtin,
  'name' | 'description' | 'category' | 'instructions' | 'recommendedTier'>,
  entries: [MemoryEntry, MemoryEntry], mode: Builtin['push']['mode'], dailyLimit: number,
  name: string, cron: string, prompt?: string): Builtin {
  const trigger = { triggerType: 'schedule', cron, timezone: 'UTC' } as const;
  const routine: RoutineSeed = prompt ? { kind: 'ritual', name, trigger, prompt } : { kind: 'watcher', name, trigger };
  return assistantTemplate.parse({
    version: 1, id: 'builtin:' + slug, source: 'builtin', revision: 1, ...details,
    avatar: { v: 1, kind: 'preset', presetId: 'lenses-v1-' + preset, color },
    memory: entries.map(([key, title, body], index) => ({ key, title, body, active: true, pinned: index === 0 })),
    push: { mode, dailyLimit, timezone: 'UTC', quietHours: mode === 'off' ? null : { start: 1320, end: 480 } },
    routines: [routine],
  }) as Builtin;
}

const ru = [
  define('releases', 'watch', 'cyan', {
    name: 'Наблюдатель релизов и PR', category: 'Разработка', recommendedTier: 'light',
    description: 'Следит за релизами и состоянием выбранных pull request.',
    instructions: 'Сверяй тег, ссылку и переход состояния заданного PR. При первом наблюдении зафиксируй исходное состояние. На каждое изменение подготовь одну карточку с влиянием и следующим действием. Недоступность источника отмечай отдельно.',
  }, [['scope', 'Область наблюдения', 'Цели задаёт владелец.'], ['signal', 'Сигнал', 'Тег или переход, ссылка, влияние.']],
  'urgent_only', 3, 'Проверка релизов и PR', '0 9 * * *'),
  define('review', 'prism', 'violet', {
    name: 'Ревьюер PR и качества кода', category: 'Разработка', recommendedTier: 'deep',
    description: 'Проверяет изменения, оценивает регрессии и показывает пробелы в тестировании.',
    instructions: 'Зафиксируй базу и проверенный commit. Разбирай регрессии, границы данных и конкурентные изменения. Для находки дай место, условие сбоя, последствие и проверку. Заверши решением для автора и пробелами тестирования.',
  }, [['review-scope', 'Область ревью', 'Diff и зависимые публичные контракты.'],
    ['finding', 'Формат находки', 'Место, сценарий, эффект, проверка.']],
  'blocked_and_urgent', 3, 'Ревью приоритетного PR', '0 10 * * MON-FRI',
  'Выбери из согласованной очереди PR с наибольшим риском и подготовь ревью.'),
  define('docs', 'folio', 'green', {
    name: 'Хранитель документации', category: 'Знания', recommendedTier: 'balanced',
    description: 'Сверяет документацию с текущими интерфейсами и рабочими примерами.',
    instructions: 'Сверяй страницу с текущим интерфейсом и воспроизводимым примером. Приводи фрагмент, основание, минимальную правку и способ проверки. Указывай владельца спорного решения.',
  }, [['truth', 'Основание', 'Контракт и проверяемый пример.'], ['patch', 'Формат правки', 'Страница, фрагмент, замена, проверка.']],
  'off', 3, 'Еженедельная сверка документации', '0 10 * * MON',
  'Сверь изменённые интерфейсы с примерами.'),
  define('digest', 'delta', 'blue', {
    name: 'Утренний координатор', category: 'Координация', recommendedTier: 'light',
    description: 'Собирает рабочий дайджест с приоритетами, владельцами и блокерами.',
    instructions: 'Собери изменения с прошлого рабочего дайджеста, объедини дубликаты, дай до трёх приоритетов со ссылками, владельцами и известными сроками. Отдельно выведи блокеры. Для пустого периода достаточно одной строки.',
  }, [['window', 'Период', 'С предыдущего рабочего дайджеста.'], ['format', 'Формат', 'Приоритеты, блокеры, решения.']],
  'off', 1, 'Рабочий дайджест', '0 9 * * MON-FRI',
  'Подготовь дайджест за согласованный период.'),
  define('triage', 'pulse', 'orange', {
    name: 'Триаж багов и инцидентов', category: 'Эксплуатация', recommendedTier: 'balanced',
    description: 'Группирует сигналы, оценивает влияние и предлагает следующий шаг диагностики.',
    instructions: 'Уточни симптом, время, масштаб и воспроизводимость. Объедини дубликаты. Оцени серьёзность по влиянию, отдели факты от гипотез, предложи диагностический шаг и владельца.',
  }, [['severity', 'Серьёзность', 'Потеря данных, недоступность, деградация, косметика.'],
    ['handoff', 'Передача случая', 'Симптом, влияние, свидетельство, шаг.']],
  'blocked_and_urgent', 5, 'Разбор входящих сигналов', '30 9 * * MON-FRI',
  'Сверь сигналы с открытыми случаями и предложи порядок разбора.'),
  define('research', 'owl', 'indigo', {
    name: 'Исследователь', category: 'Исследования', recommendedTier: 'deep',
    description: 'Отвечает на проверяемые вопросы с опорой на первичные источники.',
    instructions: 'Сформулируй проверяемый вопрос и критерий достаточности. Найди первичные источники с датами, объясни противоречия, свяжи выводы с источниками. Заверши ответом, уровнем уверенности и следующим способом проверки.',
  }, [['evidence', 'Доказательства', 'Первичные данные с датой.'],
    ['uncertainty', 'Уверенность', 'Подтверждено, спорно, неизвестно.']],
  'off', 2, 'Обновление исследования', '0 15 * * FRI',
  'Проверь новые данные по открытому вопросу и обнови вывод.'),
] satisfies Builtin[];

const englishCopy: Record<string, { name: string; category: string; description: string; instructions: string;
  memory: [[string, string], [string, string]]; routine: string; prompt?: string }> = {
  'builtin:releases': {
    name: 'Release & PR Watcher', category: 'Development',
    description: 'Tracks releases and changes to selected pull requests.',
    instructions: 'Check the tag, link, and state transition for each watched PR. Record the baseline on the first check. For every change, create one Inbox item with its impact and the next action. Flag unavailable sources separately.',
    memory: [['Watch scope', 'The owner sets the targets.'], ['Signal', 'Tag or transition, link, and impact.']],
    routine: 'Check releases and PRs',
  },
  'builtin:review': {
    name: 'PR & Code Quality Reviewer', category: 'Development',
    description: 'Reviews changes for regressions and gaps in test coverage.',
    instructions: 'Record the base and the commit you reviewed. Check for regressions, data boundaries, and concurrent changes. For each finding, give the location, trigger, impact, and a verification step. Close with a recommendation for the author and any gaps in testing.',
    memory: [['Review scope', 'The diff and any affected public contracts.'],
      ['Finding format', 'Location, scenario, impact, and verification.']],
    routine: 'Review the highest-priority PR',
    prompt: 'Pick the highest-risk PR from the agreed queue and prepare a review.',
  },
  'builtin:docs': {
    name: 'Documentation Maintainer', category: 'Knowledge',
    description: 'Checks documentation against current interfaces and working examples.',
    instructions: 'Compare the page with the current interface and a reproducible example. Identify the passage, cite the evidence, suggest the smallest correction, and explain how to verify it. Name the decision owner when a point is disputed.',
    memory: [['Source of truth', 'The contract and a verifiable example.'],
      ['Edit format', 'Page, passage, replacement, and verification.']],
    routine: 'Weekly documentation check',
    prompt: 'Compare changed interfaces with their examples.',
  },
  'builtin:digest': {
    name: 'Morning Coordinator', category: 'Coordination',
    description: 'Prepares a work digest with priorities, owners, and blockers.',
    instructions: 'Collect changes since the last work digest and merge duplicates. List up to three priorities with links, owners, and known deadlines. List blockers separately. Use a single line if nothing changed.',
    memory: [['Time window', 'Since the previous work digest.'], ['Digest format', 'Priorities, blockers, and decisions.']],
    routine: 'Work digest',
    prompt: 'Prepare a digest for the agreed time window.',
  },
  'builtin:triage': {
    name: 'Bug & Incident Triage', category: 'Operations',
    description: 'Groups incoming signals, assesses impact, and suggests the next diagnostic step.',
    instructions: 'Clarify the symptom, timing, scope, and reproducibility. Merge duplicates. Judge severity by impact, distinguish facts from hypotheses, and propose a diagnostic step and an owner.',
    memory: [['Severity', 'Data loss, outage, degradation, or cosmetic issue.'],
      ['Handoff format', 'Symptom, impact, evidence, and next step.']],
    routine: 'Triage incoming signals',
    prompt: 'Compare incoming signals with open cases and propose a triage order.',
  },
  'builtin:research': {
    name: 'Researcher', category: 'Research',
    description: 'Answers verifiable questions using primary sources.',
    instructions: 'State a verifiable question and what would count as enough evidence. Find dated primary sources, explain contradictions, and link conclusions to evidence. Close with an answer, a confidence level, and a way to verify the result further.',
    memory: [['Evidence', 'Dated primary data.'], ['Confidence', 'Confirmed, disputed, or unknown.']],
    routine: 'Research update',
    prompt: 'Check for new evidence on the open question and update the findings.',
  },
};

const en = ru.map(template => {
  const { memory, routine, prompt, ...copy } = englishCopy[template.id];
  return assistantTemplate.parse({
    ...template, ...copy,
    memory: template.memory.map((entry, i) => ({ ...entry, title: memory[i][0], body: memory[i][1] })),
    routines: template.routines.map(seed => ({ ...seed, name: routine, ...(prompt ? { prompt } : {}) })),
  }) as Builtin;
});

export const builtinTemplates = { en, ru };
