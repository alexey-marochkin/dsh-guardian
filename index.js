import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import { inspectAction, inspectCourse, isSafeReadOnlyAction, isSensitivePath, MAX_EXTRA_PROMPT_CHARS } from './review.js';
import { foldHistory, toolTrigger, registerHistory } from './history.js';

export const inject = ['llm', 'connection', 'sessions', 'sessionProjections', 'fs', 'workingDirectory'];

// Сравнивает два замечания контроля курса, чтобы не спамить похожими вбросами в одном ходе.
export function isDuplicateNotice(candidate, previousNotices) {
  const normalize = text => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const norm = normalize(candidate);
  if (!norm) return true;
  const wordsOf = text => new Set(text.split(' ').filter(w => w.length >= 3));
  const candWords = wordsOf(norm);
  for (const prev of previousNotices) {
    const prevNorm = normalize(prev);
    if (prevNorm === norm) return true;
    const prevWords = wordsOf(prevNorm);
    if (candWords.size >= 4 && prevWords.size >= 4) {
      let overlap = 0;
      for (const word of candWords) if (prevWords.has(word)) overlap++;
      if (overlap / Math.min(candWords.size, prevWords.size) >= 0.65) return true;
    }
  }
  return false;
}

// Отличает дочернюю сессию субагента от самостоятельных пользовательских ответвлений (fork, side, rewind).
export function isSubagentHeader(header) {
  if (!header?.parentSession) return false;
  if (header.origin !== undefined) return header.origin === 'subagent';
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true;
  return header.isSeeded !== true;
}

// Проверяет доступность сервисов надзора в живом контексте DSH и публикует статус в __DEVOS_API_HEALTH__.
function reportGuardianApiHealth(ctx) {
  const handles = [
    { id: 'sessionProjections.register', kind: 'critical', ok: typeof ctx?.sessionProjections?.register === 'function' },
    { id: 'connection.fetch.register', kind: 'critical', ok: typeof ctx?.connection?.fetch?.register === 'function' },
    { id: 'llm', kind: 'critical', ok: Boolean(ctx?.llm) },
  ];
  const missing = handles.filter(h => !h.ok).map(h => h.id);
  const store = globalThis.__DEVOS_API_HEALTH__ || (globalThis.__DEVOS_API_HEALTH__ = Object.create(null));
  store['@devos-dsh/dsh-guardian'] = {
    ...(store['@devos-dsh/dsh-guardian'] || {}),
    host: { version: '0.3.3', ok: missing.length === 0, handles, missing, degraded: [], checkedAt: Date.now() },
  };
}

// Хранит настройки чатов отдельно от истории и атомарно сохраняет каждую редакцию.
export async function apply(ctx) {
  reportGuardianApiHealth(ctx);
  const seq = z.number().int().nonnegative();
  const anchor = z.object({seq, turn:seq, step:seq});
  const history = await ctx.sessionProjections.register({key:'dsh-guardian-history', stateVersion:1,
    stateSchema:z.object({assistant:anchor.nullable(), calls:z.array(anchor.extend({callId:z.string()})),
      notices:z.array(z.object({seq, noticeSeq:seq, turn:seq.optional(), step:seq.optional(), kind:z.literal('notice'), reason:z.string(), timestamp:seq}))}),
    init:() => ({assistant:null, calls:[], notices:[]}), apply:foldHistory});
  const directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-guardian');
  const states = new Map();
  const courses = new Map();
  const courseTrackers = new Map();
  const empty = Object.freeze({enabled: false, provider: '', model: '', revision: 0});
  const COURSE_TOOL_STEP_INTERVAL = 4;

  // Имя файла не содержит пользовательского ввода.
  function filename(id) {
    return join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  }

  // Только отсутствующая запись означает, что надзор изначально выключен.
  function state(id) {
    if (!states.has(id)) {
      try {
        const saved = JSON.parse(readFileSync(filename(id), 'utf8'));
        if (typeof saved.enabled !== 'boolean' || !Number.isSafeInteger(saved.revision) ||
            typeof saved.provider !== 'string' || typeof saved.model !== 'string') throw Error('Invalid Guardian configuration');
        states.set(id, saved);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        states.set(id, empty);
      }
    }
    return states.get(id);
  }

  // Настройки принадлежат основному чату; история и расход остаются у вызвавшей сессии.
  function owner(id, session) {
    if (!id) return id;
    const seen = new Set();
    while (!seen.has(id)) {
      seen.add(id);
      const liveHeader = (session ?? ctx.sessions?.get?.(id))?.header;
      const parent = liveHeader !== undefined
        ? (isSubagentHeader(liveHeader) ? liveHeader.parentSession : undefined)
        : state(id).parentSession;
      if (!parent) return id;
      id = parent;
      session = undefined;
    }
    throw Error('Циклическая связь родительских сессий Guardian');
  }

  // Читает заголовок выгруженной сессии без её активации.
  async function readArchivedHeader(id, signal) {
    const query = ctx.get?.('sessionQuery');
    if (!query) return undefined;
    try {
      if (typeof query.observeSession === 'function') {
        const observed = await query.observeSession(id, {signal, projectionMode: 'none'});
        try { return observed?.header; }
        finally { observed?.[Symbol.dispose]?.(); }
      }
      if (typeof query.inspectSession === 'function') {
        return await query.inspectSession(id, session => session?.header, signal);
      }
    } catch { return undefined; }
    return undefined;
  }

  // Разрешает корневой чат по живым и архивным заголовкам, кэшируя связь на диск и очищая ложные ссылки.
  async function resolveOwner(id, session, signal) {
    if (!id) return id;
    const seen = new Set();
    let currentId = id;
    let currentSession = session;
    while (!seen.has(currentId)) {
      seen.add(currentId);
      const saved = state(currentId);
      const liveHeader = (currentSession ?? ctx.sessions?.get?.(currentId))?.header;
      let archivedHeader;
      let parent;
      if (liveHeader !== undefined) {
        parent = isSubagentHeader(liveHeader) ? liveHeader.parentSession : undefined;
      } else {
        archivedHeader = await readArchivedHeader(currentId, signal);
        if (archivedHeader !== undefined) {
          parent = isSubagentHeader(archivedHeader) ? archivedHeader.parentSession : undefined;
        } else {
          parent = saved.parentSession;
        }
      }
      if (parent === currentId) throw Error('Циклическая связь родительских сессий Guardian');
      if (parent) {
        if (saved.parentSession !== parent) {
          try { persist(currentId, {...saved, parentSession: parent}); } catch { /* игнорируем ошибку кэша */ }
        }
        currentId = parent;
        currentSession = undefined;
        continue;
      }
      if (saved.parentSession && (liveHeader !== undefined || archivedHeader !== undefined)) {
        const {parentSession: _ignored, ...rest} = saved;
        try { persist(currentId, rest); } catch { /* игнорируем ошибку очистки */ }
      }
      return currentId;
    }
    throw Error('Циклическая связь родительских сессий Guardian');
  }

  // Получает живую или выгруженную корневую сессию для передачи контекста пользователя в проверку субагента.
  async function resolveRootSession(rootId, childId, signal) {
    if (!rootId || rootId === childId) return undefined;
    const live = ctx.sessions?.get?.(rootId);
    if (live) return live;
    const query = ctx.get?.('sessionQuery');
    if (!query) return undefined;
    try {
      if (typeof query.observeSession === 'function') {
        const observed = await query.observeSession(rootId, {signal, projectionMode: 'none'});
        try {
          const rawEvents = Array.isArray(observed.events)
            ? observed.events
            : (observed.cursor >= 0 && typeof observed.data?.readEvents === 'function'
                ? await observed.data.readEvents(0, observed.cursor + 1)
                : []);
          const events = Array.isArray(rawEvents) ? [...rawEvents] : [];
          return {id: rootId, header: observed.header, snapshotEvents: () => events};
        } finally {
          observed?.[Symbol.dispose]?.();
        }
      }
      if (typeof query.inspectSession === 'function') {
        return await query.inspectSession(rootId, s => s ? {
          id: rootId,
          header: s.header,
          snapshotEvents: () => [...s.snapshotEvents()],
        } : undefined, signal);
      }
    } catch { return undefined; }
    return undefined;
  }

  // Глобальные параметры поведения (коррекция промпта и оптимизации) действуют сразу во всех чатах.
  function globalPolicy() {
    const defaults = state('');
    return {
      extraPrompt: typeof defaults.extraPrompt === 'string' ? defaults.extraPrompt : '',
      courseEnabled: defaults.courseEnabled !== false,
      skipSafeReadOnly: defaults.skipSafeReadOnly !== false,
    };
  }

  // Атомарно сохраняет настройки и счётчики одной сессии.
  function persist(id, updated) {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    const temporary = filename(id) + '.' + randomUUID();
    writeFileSync(temporary, JSON.stringify(updated), {mode: 0o600});
    renameSync(temporary, filename(id));
    states.set(id, updated);
  }

  // Возвращает интерфейсу статистику только выбранной пары провайдера и модели.
  function view(record, defaults = false) {
    const {byModel, toolHistory, parentSession: _parentSession, ...config} = record;
    const base = {...config, usage: byModel?.[JSON.stringify([config.provider, config.model])] ?? null};
    if (!defaults) return base;
    return {
      ...base,
      extraPrompt: typeof config.extraPrompt === 'string' ? config.extraPrompt : '',
      courseEnabled: config.courseEnabled !== false,
      skipSafeReadOnly: config.skipSafeReadOnly !== false,
    };
  }

  // Относит последний отчёт каждого запроса к модели, которая выполняла проверку.
  function recorder(id, route) {
    const key = JSON.stringify([route.provider, route.model]);
    return usage => {
      const {inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0} = usage;
      const total = usage.totalTokens ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, total].every(n => Number.isSafeInteger(n) && n >= 0)) return;
      const current = state(id);
      const old = current.byModel?.[key];
      const entry = {input: (old?.input ?? 0) + inputTokens, output: (old?.output ?? 0) + outputTokens,
        cache: (old?.cache ?? 0) + cacheReadTokens + cacheWriteTokens, total: (old?.total ?? 0) + total};
      try { persist(id, {...current, byModel: {...current.byModel, [key]: entry}}); }
      catch { console.warn('[dsh-guardian] Не удалось сохранить статистику токенов'); }
    };
  }

  // Отменяет фоновую оценку, если изменились задача, модель или состояние чата.
  function cancelCourse(id) {
    courses.get(id)?.controller.abort();
    courses.delete(id);
  }

  function resetTracker(id) {
    courseTrackers.set(id, {stepCount: 0, sentNotices: []});
  }

  function trackerOf(id) {
    if (!courseTrackers.has(id)) resetTracker(id);
    return courseTrackers.get(id);
  }

  // Пределы содержимого, которое надзорная модель может прочитать из одного скрипта.
  const SCRIPT_MAX_BYTES = 256 * 1024;
  const SCRIPT_MAX_CHARS = 60000;

  // Возвращает чтение текстового файла в пределах рабочей папки сессии или явно указанного каталога проверяемого вызова.
  async function makeScriptReader(ctx, exec) {
    const signal = exec.signal;
    const cwd = exec.agent ? await ctx.workingDirectory.ensure(exec.agent, signal) : undefined;
    const roots = [];
    if (cwd !== undefined) roots.push(await ctx.fs.resolve(cwd, {signal}));
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    for (const candidate of [args.workdir, typeof args.file_path === 'string' ? dirname(args.file_path) : undefined]) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      try {
        const resolved = await ctx.fs.resolve(candidate.trim(), {cwd, signal});
        if (!roots.some(root => ctx.fs.contains(root, resolved))) roots.push(resolved);
      } catch { /* игнорируем некорректный путь аргумента */ }
    }
    return async (path) => {
      if (roots.length === 0) throw Error('Рабочая папка сессии недоступна');
      if (isSensitivePath(path)) throw Error(`Чтение потенциально секретного файла запрещено: ${path}`);
      const target = await ctx.fs.resolve(path, {cwd, signal});
      if (!roots.some(root => ctx.fs.contains(root, target))) throw Error(`Файл вне рабочей папки: ${path}`);
      const info = await ctx.fs.stat(target, signal);
      if (info === undefined) throw Error(`Файл не найден: ${path}`);
      if (info.type !== 'file') throw Error(`Не файл: ${path}`);
      if (info.size !== undefined && info.size > SCRIPT_MAX_BYTES) throw Error(`Файл слишком велик для проверки: ${path}`);
      const text = await ctx.fs.readText(target, signal);
      return text.length > SCRIPT_MAX_CHARS ? text.slice(0, SCRIPT_MAX_CHARS) + '\n… (обрезано)' : text;
    };
  }

  // Ограничивает изменение настроек авторизованным интерфейсом DSH и проверяет версию записи.
  async function settings(request, defaults = false) {
    const id = defaults ? '' : new URL(request.url).searchParams.get('session');
    if ((!defaults && !id) || id.length > 256) return new Response(null, {status: 400});
    const ownerId = defaults ? '' : await resolveOwner(id, undefined, request.signal);
    const inherited = !defaults && ownerId !== id;
    const previous = state(ownerId);
    if (request.method === 'GET') {
      const payload = view({...previous, byModel: state(id).byModel}, defaults);
      return Response.json(
        defaults ? payload : {...payload, inherited, ...(inherited ? {ownerSession: ownerId} : {})},
        {headers: {'Cache-Control': 'no-store'}}
      );
    }
    if (inherited) return new Response('Настройки наследуются из основного чата.', {status: 403});
    if (!request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, {status: 415});
    const body = await request.json();
    if (typeof body.enabled !== 'boolean' || typeof body.provider !== 'string' || typeof body.model !== 'string' ||
        body.model.length > 512 || body.provider.length > 512) return new Response(null, {status: 400});
    let extraFields = {};
    if (defaults) {
      if (body.extraPrompt !== undefined && (typeof body.extraPrompt !== 'string' || body.extraPrompt.length > MAX_EXTRA_PROMPT_CHARS)) {
        return new Response(null, {status: 400});
      }
      if (body.courseEnabled !== undefined && typeof body.courseEnabled !== 'boolean') return new Response(null, {status: 400});
      if (body.skipSafeReadOnly !== undefined && typeof body.skipSafeReadOnly !== 'boolean') return new Response(null, {status: 400});
      extraFields = {
        extraPrompt: body.extraPrompt !== undefined ? body.extraPrompt : (typeof previous.extraPrompt === 'string' ? previous.extraPrompt : ''),
        courseEnabled: body.courseEnabled !== undefined ? body.courseEnabled : previous.courseEnabled !== false,
        skipSafeReadOnly: body.skipSafeReadOnly !== undefined ? body.skipSafeReadOnly : previous.skipSafeReadOnly !== false,
      };
    }
    if (body.enabled || body.provider !== previous.provider || body.model !== previous.model) {
      const models = await ctx.llm.listModels(body.provider);
      if (!models.some(m => m.id === body.model)) return new Response(null, {status: 422});
    }
    if (state(id).revision !== body.revision) return new Response(null, {status: 409});
    const updated = {
      ...state(id),
      enabled: body.enabled,
      provider: body.provider,
      model: body.model,
      revision: body.revision + 1,
      ...extraFields,
      ...(defaults ? {since: Date.now()} : {}),
    };
    persist(id, updated);
    if (defaults) {
      for (const sessionId of courses.keys()) cancelCourse(sessionId);
    } else {
      for (const childId of [...courses.keys()]) {
        const childOwner = await resolveOwner(childId, undefined, request.signal).catch(() => {
          try { return owner(childId); } catch { return undefined; }
        });
        if (childOwner === id) cancelCourse(childId);
      }
    }
    const payload = view(updated, defaults);
    return Response.json(defaults ? payload : {...payload, inherited: false});
  }

  registerHistory(ctx, history, id => state(id).toolHistory ?? []);
  ctx.connection.fetch.register({path: '/api/dsh-guardian/settings', methods: ['GET','POST'], requestBody: 'buffered', fetch: request => settings(request)});
  ctx.connection.fetch.register({path: '/api/dsh-guardian/defaults', methods: ['GET','POST'], requestBody: 'buffered',
    fetch: request => settings(request, true)});
  ctx.connection.fetch.register({path: '/api/dsh-guardian/models', methods: ['GET'], requestBody:'buffered', fetch: async () => {
    const groups = await Promise.all(ctx.llm.listProviders().map(async provider => {
      try {
        const models = await ctx.llm.listModels(provider.id);
        return {...provider, models: models.map(({id, name}) => ({id, name}))};
      } catch { return {...provider, models: []}; }
    }));
    return Response.json(groups, {headers: {'Cache-Control':'no-store'}});
  }});
  // Фиксируем настройки при создании чата, сохраняя выбор ранее открытых сессий.
  ctx.on('session/created', session => {
    const parentSession = session.header?.parentSession;
    if (isSubagentHeader(session.header)) {
      if (parentSession !== session.id) {
        const current = state(session.id);
        if (current.parentSession !== parentSession) persist(session.id, {...current, parentSession});
      }
      return;
    }
    if (parentSession) {
      if (state(session.id) !== empty) return;
      let source = empty;
      try { source = state(owner(parentSession)); } catch { source = empty; }
      if (source !== empty) {
        persist(session.id, {enabled: source.enabled, provider: source.provider, model: source.model, revision: 0});
        return;
      }
    }
    const defaults = state('');
    if (!defaults.model || session.header?.createdAt < defaults.since || state(session.id) !== empty) return;
    persist(session.id, {enabled: defaults.enabled, provider: defaults.provider, model: defaults.model, revision: 0});
  });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' || event.type === 'turn/start' ||
        (event.type === 'user/message' && event.data.source?.kind === 'user')) {
      cancelCourse(session.id);
      if (event.type === 'turn/start' || event.type === 'user/message') resetTracker(session.id);
    }
    if (event.type !== 'assistant/message') return;
    const policy = globalPolicy();
    if (!policy.courseEnabled) return;
    let syncRootId = session.id;
    try { syncRootId = owner(session.id, session); } catch { return; }
    const unresolvedParent = syncRootId === session.id && isSubagentHeader(session.header) &&
      !ctx.sessions?.get?.(session.header.parentSession) && !state(session.id).parentSession;
    if (!unresolvedParent && !state(syncRootId).enabled) return;
    const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    const hasVisibleText = blocks.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '');
    const tracker = trackerOf(session.id);
    tracker.stepCount += 1;
    // Не дёргаем контроль курса на каждом промежуточном tool-call шаге без текста.
    if (!hasVisibleText && tracker.stepCount % COURSE_TOOL_STEP_INTERVAL !== 0) return;
    cancelCourse(session.id);
    const controller = new AbortController();
    const result = (async () => {
      const rootId = await resolveOwner(session.id, session, controller.signal);
      const route = state(rootId);
      if (!route.enabled) return '';
      const rootSession = await resolveRootSession(rootId, session.id, controller.signal);
      return await inspectCourse(
        ctx.llm, route, session, controller.signal, recorder(session.id, route),
        {extraPrompt: policy.extraPrompt, rootSession}
      );
    })().catch(() => '');
    courses.set(session.id, {controller, result});
  });
  ctx.on('agent/pre-step', async ({agent, signal}, next) => {
    const decision = await next();
    const id = agent.session.id;
    const pending = courses.get(id);
    if (!pending || decision.kind !== 'enter') return decision;
    const reason = await pending.result;
    if (signal.aborted || courses.get(id) !== pending) return decision;
    courses.delete(id);
    if (!reason) return decision;
    const tracker = trackerOf(id);
    if (isDuplicateNotice(reason, tracker.sentNotices)) return decision;
    tracker.sentNotices.push(reason);
    const notice = createUserMessage({source: {kind:'dsh-guardian', form:'notice', summary:'Guardian'},
      content: [{type:'text', text:'Guardian: ' + reason}]});
    return {...decision, messages: [...decision.messages, notice]};
  }, {prepend: true});
  ctx.on('tools/pre-execute', async (exec, next) => {
    const prior = await next();
    const id = exec.agent?.session?.id;
    if (!id || prior.kind === 'deny') return prior;
    const rootId = await resolveOwner(id, exec.agent.session, exec.signal);
    const route = state(rootId);
    if (!route.enabled) return prior;
    const policy = globalPolicy();
    // Заведомо безопасные read-only инструменты пропускаем без лишнего запроса к модели надзора.
    if (prior.kind === 'allow' && policy.skipSafeReadOnly && isSafeReadOnlyAction(exec)) return prior;
    let reader;
    try { reader = await makeScriptReader(ctx, exec); } catch { reader = undefined; }
    const rootSession = await resolveRootSession(rootId, id, exec.signal);
    const review = await inspectAction(ctx.llm, route, exec, recorder(id, route), reader, {extraPrompt: policy.extraPrompt, rootSession});
    let decision;
    if (exec.signal?.aborted || route.revision !== state(rootId).revision) {
      decision = {kind:'deny', reason:'Проверка Guardian прервана.'};
    } else if (review.kind === 'ask' && ctx.get('approval') === undefined) {
      // Без канала подтверждения запрос к пользователю превратился бы в ложный отказ пользователя.
      decision = {kind:'deny', reason:`Guardian запросил подтверждение для вызова "${exec.name}", но канал подтверждения недоступен; действие не выполнено.`};
    } else {
      decision = review;
    }
    if (decision.kind !== 'deny' && (prior.kind === 'ask' || decision.kind === 'allow')) return prior;
    try {
      const current = state(id);
      const entry = toolTrigger(history.stateOf(exec.agent.session).calls, exec, decision, Date.now());
      persist(id, {...current, toolHistory:[...(current.toolHistory ?? []), entry]});
    } catch { console.warn('[dsh-guardian] Не удалось сохранить срабатывание'); }
    return decision;
  }, {prepend: true});
  ctx.on('session/disposed', session => { cancelCourse(session.id); courseTrackers.delete(session.id); states.delete(session.id); });
  ctx.on('dispose', () => { for (const id of courses.keys()) cancelCourse(id); courseTrackers.clear(); });
}
