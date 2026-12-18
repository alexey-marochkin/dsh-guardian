import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {registerHooks} from 'node:module';

// Подменяет только неиспользуемую в этом сценарии сборку сообщений и описание схемы проекции.
// Сами обработчики Guardian, проверка ревизии и запись на диск остаются реальными.
async function loadHost() {
  const stub = {
    '@deepseek-ai/dsh-llm':'export function createUserMessage(){throw Error("unexpected review")}',
    zod:'const chain=new Proxy(()=>chain,{get:()=>chain});export const z=chain'
  };
  const hook = registerHooks({resolve(name,ctx,next){
    return Object.hasOwn(stub,name) ? {url:'data:text/javascript,'+encodeURIComponent(stub[name]),shortCircuit:true} : next(name,ctx);
  }});
  try {return (await import('../index.js')).apply;} finally {hook.deregister();}
}

// Подключает реальные HTTP-обработчики Guardian к тестовому контексту без активного чата.
async function mount({sessions, sessionQuery, llmStream} = {}) {
  const routes = new Map(), events = new Map();
  const apply = await loadHost();
  await apply({
    llm:{
      listProviders:()=>[{id:'p',name:'Provider'}],
      listModels:async id=>id==='p' ? [{id:'m',name:'Reviewer'},{id:'m2',name:'Другой рецензент'}] : [],
      ...(llmStream ? {stream: llmStream} : {}),
    },
    sessions: sessions ? {get: id => sessions.get(id)} : undefined,
    get: name => name === 'sessionQuery' ? sessionQuery : undefined,
    sessionProjections:{register: async()=>({stateOf:()=>({assistant:null, calls:[], notices:[]})})}, inject:()=>{},
    connection:{fetch:{register:r=>routes.set(r.path,r.fetch)}}, on:(event,fn)=>events.set(event,fn)
  });
  assert.ok(routes.has('/api/dsh-guardian/history'),'Маршрут истории должен регистрироваться и без sessionQuery');
  // Делает запрос с теми же заголовками и полями, что отправляет форма.
  async function request(path, value) {
    const url = new URL('/api/dsh-guardian/'+path,'http://localhost');
    return routes.get(url.pathname)(new Request(url,value===undefined ? {} : {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)
    }));
  }
  return {
    request,
    create:(id,parentSession,extraHeader={})=>events.get('session/created')({id,header:{createdAt:Date.now(),parentSession,...extraHeader}}),
    emit:(event,...args)=>events.get(event)(...args),
  };
}

// Проверяет выбор модели, оба режима и сохранение настроек независимо от уже созданных чатов.
test('Настройки плагина задают модель и надзор только новым сессиям', async t => {
  const home = await mkdtemp(join(tmpdir(),'guardian-defaults-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async()=>{
    if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    assert.equal(dirname(home),tmpdir());
    await rm(home,{recursive:true,force:true});
  });
  const app = await mount();
  const initial = await (await app.request('defaults')).json();
  assert.deepEqual([initial.model,initial.enabled,initial.revision],['',false,0]);
  const groups = await (await app.request('models')).json();
  const selected = await app.request('defaults',{...initial,provider:groups[0].id,model:groups[0].models[0].id});
  assert.equal(selected.status,200);
  const enabled = await app.request('defaults',{...await selected.json(),enabled:true});
  assert.equal(enabled.status,200);
  app.create('before');
  const disabled = await app.request('defaults',{...await enabled.json(),enabled:false});
  assert.equal(disabled.status,200);
  assert.equal((await app.request('defaults',{...initial,provider:'p',model:'m',enabled:false})).status,409);
  const reopened = await mount();
  const saved = await (await reopened.request('defaults')).json();
  assert.deepEqual([saved.provider,saved.model,saved.enabled],['p','m',false]);
  reopened.create('after');
  for(const [id,expected] of [['before',true],['after',false]]) {
    const chat = await (await reopened.request('settings?session='+id)).json();
    assert.deepEqual([chat.provider,chat.model,chat.enabled],['p','m',expected]);
    assert.equal(chat.inherited,false);
  }
  // Вложенные агенты следуют текущему состоянию корня, а не настройкам новых чатов.
  reopened.create('child','before'); reopened.create('grandchild','child');
  const child = () => reopened.request('settings?session=grandchild').then(r=>r.json());
  const childState = await child();
  assert.equal(childState.enabled,true);
  assert.equal(childState.inherited,true);
  assert.equal(childState.ownerSession,'before');
  const root = await (await reopened.request('settings?session=before')).json();
  const rootUpdated = await reopened.request('settings?session=before',{...root,enabled:false,model:'m2'});
  assert.equal(rootUpdated.status,200);
  assert.equal((await rootUpdated.json()).inherited,false);
  assert.deepEqual([(await child()).enabled,(await child()).model],[false,'m2']);
  assert.equal((await reopened.request('settings?session=grandchild',{...root,enabled:true})).status,403);
  reopened.create('subagent-fork','before',{origin:'subagent',isSeeded:true});
  const forkedSub = await (await reopened.request('settings?session=subagent-fork')).json();
  assert.deepEqual([forkedSub.enabled,forkedSub.model,forkedSub.inherited,forkedSub.ownerSession],[false,'m2',true,'before']);
  assert.equal((await reopened.request('settings?session=subagent-fork',{...root,enabled:true})).status,403);
  const again = await mount();
  assert.equal((await (await again.request('settings?session=grandchild')).json()).enabled,false);
  // Сохранение пользовательской коррекции промпта и флагов оптимизации.
  const tuned = await reopened.request('defaults', {
    ...saved,
    extraPrompt: 'Разрешай npm test в рабочих форках',
    courseEnabled: false,
    skipSafeReadOnly: false,
  });
  assert.equal(tuned.status, 200);
  const tunedBody = await tuned.json();
  assert.equal(tunedBody.extraPrompt, 'Разрешай npm test в рабочих форках');
  assert.equal(tunedBody.courseEnabled, false);
  assert.equal(tunedBody.skipSafeReadOnly, false);
  const reloaded = await mount();
  const afterReload = await (await reloaded.request('defaults')).json();
  assert.equal(afterReload.extraPrompt, 'Разрешай npm test в рабочих форках');
  assert.equal(afterReload.courseEnabled, false);
  assert.equal(afterReload.skipSafeReadOnly, false);
});

test('Пользовательские ответвления (fork, side, rewind) копируют настройки, но остаются независимыми', async t => {
  const home = await mkdtemp(join(tmpdir(),'guardian-branches-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async()=>{
    if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    await rm(home,{recursive:true,force:true});
  });
  const app = await mount();
  app.create('root');
  const rootInit = await (await app.request('settings?session=root')).json();
  assert.equal((await app.request('settings?session=root',{...rootInit,enabled:true,provider:'p',model:'m'})).status,200);

  app.create('forked','root',{isSeeded:true});
  app.create('sided','root',{origin:'side',isSeeded:true});
  app.create('rewound','root',{origin:'rewind',isSeeded:true});
  for (const id of ['forked','sided','rewound']) {
    const branch = await (await app.request('settings?session='+id)).json();
    assert.deepEqual([branch.enabled,branch.provider,branch.model,branch.inherited],[true,'p','m',false]);
    assert.equal(branch.ownerSession,undefined);
    assert.equal(branch.parentSession,undefined);
  }

  const rootCurrent = await (await app.request('settings?session=root')).json();
  assert.equal((await app.request('settings?session=root',{...rootCurrent,enabled:false,model:'m2'})).status,200);
  for (const id of ['forked','sided','rewound']) {
    const branch = await (await app.request('settings?session='+id)).json();
    assert.deepEqual([branch.enabled,branch.model,branch.inherited],[true,'m',false]);
  }

  const forkedBefore = await (await app.request('settings?session=forked')).json();
  const forkedUpdate = await app.request('settings?session=forked',{...forkedBefore,enabled:false,model:'m2'});
  assert.equal(forkedUpdate.status,200);
  const forkedAfter = await forkedUpdate.json();
  assert.deepEqual([forkedAfter.enabled,forkedAfter.model,forkedAfter.inherited],[false,'m2',false]);
});

test('Архивная цепочка субагента разрешается через observeSession, а ложный parentSession у rewind очищается', async t => {
  const home = await mkdtemp(join(tmpdir(),'guardian-archived-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async()=>{
    if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    await rm(home,{recursive:true,force:true});
  });
  let disposedMid = false;
  const archived = new Map([
    ['mid',{header:{id:'mid',parentSession:'root',origin:'subagent',isSeeded:false},events:[],[Symbol.dispose](){disposedMid=true;}}],
    ['leaf',{header:{id:'leaf',parentSession:'mid',origin:'subagent',isSeeded:false},events:[]}],
    ['legacy-rewind',{header:{id:'legacy-rewind',parentSession:'root',origin:'rewind',isSeeded:true},events:[]}],
  ]);
  const sessionQuery = {
    observeSession: async id => {
      const entry = archived.get(id);
      if (!entry) throw Object.assign(new Error('not found'), {code:'SESSION_QUERY_SESSION_NOT_FOUND'});
      return entry;
    },
  };
  // Имитируем старую запись rewind с ошибочным parentSession на диске.
  const legacyApp = await mount();
  legacyApp.create('root');
  const rootInit = await (await legacyApp.request('settings?session=root')).json();
  await legacyApp.request('settings?session=root',{...rootInit,enabled:true,provider:'p',model:'m'});
  legacyApp.create('legacy-rewind','root');
  assert.equal((await (await legacyApp.request('settings?session=legacy-rewind')).json()).inherited,true);

  const app = await mount({sessionQuery});
  const leaf = await (await app.request('settings?session=leaf')).json();
  assert.deepEqual([leaf.enabled,leaf.provider,leaf.model,leaf.inherited,leaf.ownerSession],[true,'p','m',true,'root']);
  assert.equal(disposedMid,true);

  const rewound = await (await app.request('settings?session=legacy-rewind')).json();
  assert.deepEqual([rewound.enabled,rewound.inherited],[false,false]);
  assert.equal((await app.request('settings?session=legacy-rewind',{...rewound,enabled:true,provider:'p',model:'m2'})).status,200);

  // Проверяем, что после очистки parentSession на диске связь с root не возвращается даже без sessionQuery.
  const offline = await mount();
  const rewoundOffline = await (await offline.request('settings?session=legacy-rewind')).json();
  assert.deepEqual([rewoundOffline.enabled,rewoundOffline.model,rewoundOffline.inherited],[true,'m2',false]);
});

test('tools/pre-execute для субагента использует настройки и контекст основного чата, но изолирует расход и историю', async t => {
  const home = await mkdtemp(join(tmpdir(),'guardian-exec-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async()=>{
    if(previous===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    await rm(home,{recursive:true,force:true});
  });
  const rootSession = {
    id:'root',
    header:{id:'root',createdAt:Date.now(),isSeeded:false},
    snapshotEvents:()=>[{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'Разрешаю редактировать README.md в проекте'}]}}],
  };
  const subSession = {
    id:'sub',
    header:{id:'sub',createdAt:Date.now(),parentSession:'root',origin:'subagent',isSeeded:false},
    inheritedEventCount:0,
    snapshotEvents:()=>[
      {type:'user/message',data:{source:{kind:'subagent'},content:[{type:'text',text:'Отредактируй README.md'}]}},
      {type:'tool/call',seq:2,data:{turn:1,step:1,callId:'c1',name:'edit',arguments:'{"file_path":"README.md"}'}},
    ],
  };
  const sessions = new Map([['root',rootSession],['sub',subSession]]);
  let capturedRequest;
  const app = await mount({
    sessions,
    llmStream: async function* (request) {
      capturedRequest = request;
      yield {type:'usage',usage:{inputTokens:100,outputTokens:20,totalTokens:120}};
      yield {type:'block-end',block:{type:'text',text:JSON.stringify({outcome:'deny',rationale:'Тестовая блокировка'})}};
      yield {type:'finish',reason:{kind:'stop'}};
    },
  });
  const rootInit = await (await app.request('settings?session=root')).json();
  assert.equal((await app.request('settings?session=root',{...rootInit,enabled:true,provider:'p',model:'m'})).status,200);

  const decision = await app.emit('tools/pre-execute', {
    agent:{session:subSession},
    name:'edit',
    callId:'c1',
    arguments:{file_path:'README.md'},
  }, async () => ({kind:'allow'}));
  assert.equal(decision.kind,'deny');
  assert.equal(capturedRequest.provider,'p');
  assert.equal(capturedRequest.model,'m');
  const payload = JSON.parse(capturedRequest.messages[0].content[0].text);
  assert.equal(payload.history.latestUserRequest.text,'Разрешаю редактировать README.md в проекте');
  assert.deepEqual(payload.history.delegatedTask,{role:'delegated-task',text:'Отредактируй README.md'});

  const rootAfter = await (await app.request('settings?session=root')).json();
  const subAfter = await (await app.request('settings?session=sub')).json();
  assert.equal(rootAfter.usage,null);
  assert.equal(subAfter.usage.total,120);
  assert.deepEqual(await (await app.request('history?session=root')).json(),[]);
  const subHistory = await (await app.request('history?session=sub')).json();
  assert.equal(subHistory.length,1);
  assert.equal(subHistory[0].kind,'deny');
});
