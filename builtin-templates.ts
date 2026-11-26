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

export const builtinTemplates = [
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
