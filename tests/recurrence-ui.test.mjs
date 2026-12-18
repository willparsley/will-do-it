import test from 'node:test';
import assert from 'node:assert/strict';
import { driver, nodes, text, button } from './helpers/react-driver.mjs';

const user = { id:'user' };
const streams = [
  {id:'old-stream',user_id:'user',title:'Old',state:'in_progress',area:'work',position:0},
  {id:'new-stream',user_id:'user',title:'New',state:'in_progress',area:'personal',position:1},
  {id:'uncategorized',user_id:'user',title:'Uncategorized',state:'in_progress',area:'neutral',position:999},
];
const base = {id:'card',user_id:'user',stream_id:'old-stream',title:'Take a walk',status:'waiting',position:0,is_recurring:true,recurrence_source_id:'source',due_at:'2026-10-15T04:00:42.123Z',remind_at:'2026-10-15T12:00:18.987Z'};
function notifications() {
  const errors = [], successes = [];
  return { errors, successes, module:{toast:{error:m=>errors.push(m),success:m=>successes.push(m)}} };
}

// These invoke the real TSX handlers and rerender with controlled hook state.
// HTTP is mocked; SQL integration lives in recurrence.test.mjs.
test('editing only a title preserves exact date instants and uses the source current stream', async () => {
  const notices = notifications();
  const calls = [];
  let updated;
  const card = {...base,status:'complete',recurrence_stream_id:'new-stream'};
  const supabase = {rpc(name,args) {calls.push({name,args});return {async single(){return {data:{...card,...args.p_changes},error:null};}};}};
  const ui = driver('components/EditCardModal.tsx','EditCardModal',{
    card,streams,onClose(){},onCardDeleted(){},onCardUpdated:c=>{updated=c;},
  },{'@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module});
  let tree = ui.render();
  nodes(tree,n=>n.type==='input' && n.props.type==='text')[0].props.onChange({target:{value:'New title'}});
  tree=ui.render();
  await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
  assert.equal(calls[0].name,'save_card');
  assert.equal(calls[0].args.p_changes.due_at,base.due_at);
  assert.equal(calls[0].args.p_changes.remind_at,base.remind_at);
  assert.equal(calls[0].args.p_changes.stream_id,'new-stream');
  assert.equal(calls[0].args.p_expected_status,'complete');
  assert.equal(updated.title,'New title');
  assert.equal(notices.errors.length,0);
});

test('reopening errors from Supabase are visible and never reported as success', async () => {
  const notices = notifications();
  let closed=false,updated=false;
  const supabase={rpc(){return {async single(){return {error:{message:'This recurrence already has a pending card'}};}};}};
  const ui=driver('components/EditCardModal.tsx','EditCardModal',{card:{...base,status:'complete'},streams,onClose(){closed=true;},onCardUpdated(){updated=true;},onCardDeleted(){}},
    {'@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module});
  let tree=ui.render();
  nodes(tree,n=>n.props?.onValueChange && n.props.value==='complete')[0].props.onValueChange('waiting');
  tree=ui.render();
  // Expected error is logged by the component; keep test output focused.
  const log=console.error;console.error=()=>{};
  try {await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});} finally {console.error=log;}
  assert.equal(closed,false);assert.equal(updated,false);
  assert.ok(text(ui.render()).includes('This recurrence already has a pending card'));
  assert.equal(nodes(ui.render(),n=>n.props?.role==='alert').length,1);
  assert.equal(notices.successes.length,0);
});

test('closing a stream discovers sources without pending cards and requires separate explicit move/stop choices', async () => {
  const notices=notifications(),calls=[];
  let updated;
  const sources=[{id:'one',base_title:'Walk'},{id:'two',base_title:'Read'}];
  const supabase={rpc(name,args){calls.push({name,args});
    if(name==='recurrences_for_stream')return Promise.resolve({data:sources,error:null});
    return {async single(){return {data:{...streams[0],state:args.p_state},error:null};}};
  }};
  const ui=driver('components/EditStreamModal.tsx','EditStreamModal',{
    stream:streams[0],streams,onClose(){},onStreamUpdated:s=>{updated=s;},onStreamDeleted(){},
  },{'@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module});
  let tree=ui.render();
  nodes(tree,n=>n.props?.onValueChange && n.props.value==='in_progress')[0].props.onValueChange('complete');
  tree=ui.render();await button(tree,'Save Changes').props.onClick();
  assert.deepEqual(calls.map(c=>c.name),['recurrences_for_stream']);
  tree=ui.render();
  assert.ok(text(tree).includes('Choose what happens to each recurrence'));
  nodes(tree,n=>n.props.id==='recurrence-one')[0].props.onValueChange('move');
  tree=ui.render();
  nodes(tree,n=>n.props['aria-label']==='Move Walk to stream')[0].props.onValueChange('new-stream');
  tree=ui.render();
  nodes(tree,n=>n.props.id==='recurrence-two')[0].props.onValueChange('stop');
  tree=ui.render();await button(tree,'Save Changes').props.onClick();
  assert.deepEqual(calls.at(-1).args.p_recurrences,[{source_id:'one',action:'move',stream_id:'new-stream'},{source_id:'two',action:'stop'}]);
  assert.equal(calls.at(-1).name,'save_stream');
  assert.equal(updated.state,'complete');
});

test('stream deletion uses only the atomic RPC and leaves the modal open on rehome failure', async () => {
  const notices=notifications(),calls=[];
  let closed=false,deleted=false;
  const supabase={from(){return {select(){return this;},async eq(){return {count:1,error:null};}};},async rpc(name,args){calls.push({name,args});return {error:{message:'Rehome failed'}};}};
  const ui=driver('components/EditStreamModal.tsx','EditStreamModal',{
    stream:streams[0],streams,onClose(){closed=true;},onStreamUpdated(){},onStreamDeleted(){deleted=true;},
  },{'@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module});
  let tree=ui.render();await button(tree,'Delete Stream').props.onClick();
  tree=ui.render();
  const log=console.error;console.error=()=>{};
  try {await button(tree,'Delete & Move Cards').props.onClick();} finally {console.error=log;}
  assert.deepEqual(calls,[{name:'delete_stream_rehoming',args:{p_stream_id:'old-stream',p_target_id:'uncategorized'}}]);
  assert.equal(closed,false);assert.equal(deleted,false);
  assert.deepEqual(notices.errors,['Rehome failed']);
});

test('weekly intervals remain visible after switching from every-N-days and recurring creation is one atomic request', async () => {
  const notices=notifications(),calls=[];
  const supabase={auth:{onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};},async getUser(){return {data:{user}};}},rpc(name,args){calls.push({name,args});return {async single(){return {data:{...base,title:args.p_title},error:null};}};}};
  const ui=driver('components/AddCardModal.tsx','AddCardModal',{streams,onClose(){},onCardCreated(){}},
    {'@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module});
  let tree=ui.render();
  nodes(tree,n=>n.type==='input' && n.props.type==='text')[0].props.onChange({target:{value:'Weekly walk'}});
  nodes(tree,n=>n.type==='summary' && text(n).includes('Repeat'))[0].props.onClick({preventDefault(){}});
  tree=ui.render();
  nodes(tree,n=>n.props?.onValueChange && n.props.id==='card-frequency')[0].props.onValueChange('every_n_days');
  tree=ui.render();
  nodes(tree,n=>n.type==='input' && n.props.type==='number')[0].props.onChange({target:{value:'3'}});
  tree=ui.render();
  nodes(tree,n=>n.props?.onValueChange && n.props.value==='every_n_days')[0].props.onValueChange('weekly');
  tree=ui.render();
  assert.equal(nodes(tree,n=>n.type==='input' && n.props.type==='number')[0].props.value,3);
  assert.ok(text(tree).includes('weeks'));
  nodes(tree,n=>n.props?.['aria-label']==='Monday')[0].props.onChange({target:{checked:true}});
  tree=ui.render();
  await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'create_recurring_card_with_prerequisite');
  assert.equal(calls[0].args.p_frequency,'weekly');
  assert.equal(calls[0].args.p_interval,3);
  assert.equal(calls[0].args.p_due_at,null);
});

test('workspace refresh calls conditional promotion and hydrates cards before displaying archive filters', async () => {
  const notices=notifications(),calls=[];
  const source={id:'source',stream_id:'new-stream',base_title:'Walk',last_completed_at:new Date().toISOString(),recurrence_timezone:'America/New_York'};
  const card={...base,status:'complete',completed_at:new Date().toISOString()};
  const supabase={auth:{onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};},async getUser(){return {data:{user},error:null};}},async rpc(name){calls.push(name);return {data:0,error:null};},from(table){return {select(){return this;},eq(){return table==='streams'?this:Promise.resolve({data:table==='cards'?[card]:[source],error:null});},async order(){return {data:streams,error:null};}};}};
  const ui=driver('app/page.tsx','default',{}, {
    '@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module,
    '@dnd-kit/core':{useSensors:()=>[],useSensor:()=>null,MouseSensor(){},TouchSensor(){},KeyboardSensor: class { static activators = []; },DndContext(){},DragOverlay(){},pointerWithin(){}},
  });
  ui.render();ui.effects[0]();
  await new Promise(resolve=>setTimeout(resolve,0));
  let tree=ui.render();
  assert.deepEqual(calls,['generate_recurring_instances','promote_due_cards']);
  button(tree,'All').props.onClick();tree=ui.render();
  const displayed=nodes(tree,n=>n.props.card?.id==='card')[0].props.card;
  assert.equal(displayed.last_completed_at,source.last_completed_at);
  assert.equal(displayed.recurrence_stream_id,'new-stream');
  button(tree,'Archive').props.onClick();tree=ui.render();
  const period=nodes(tree,n=>n.props?.onValueChange && n.props.value==='week')[0];
  assert.ok(period);
  const groups=nodes(tree,n=>n.props.cards?.some(c=>c.id==='card'));
  assert.equal(groups.length,1);
  period.props.onValueChange('all');tree=ui.render();
  assert.ok(nodes(tree,n=>n.props?.onValueChange && n.props.value==='all').length);
});

for (const refreshFails of [false,true]) test(`workspace stays visible during a delayed refresh, including when refresh ${refreshFails ? 'fails' : 'succeeds'}`, async () => {
  const notices=notifications();
  let reads=0,releaseInitial,releaseRefresh;
  let storedCard={...base};
  const supabase={
    auth:{onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};},async getUser(){return {data:{user}};}},
    async rpc(){return {data:0};},
    from(table){return {
      select(){return this;},
      eq(){return table==='streams'?this:Promise.resolve({data:table==='cards'?[storedCard]:[]});},
      order(){return new Promise(resolve=>{if(++reads===1)releaseInitial=resolve;else releaseRefresh=resolve;});},
    };},
  };
  const ui=driver('app/page.tsx','default',{}, {
    '@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module,
    '@dnd-kit/core':{useSensors:()=>[],useSensor:()=>null,MouseSensor(){},TouchSensor(){},KeyboardSensor: class { static activators = []; },DndContext(){},DragOverlay(){},pointerWithin(){}},
  });
  assert.ok(text(ui.render()).includes('Loading streams and cards'));
  assert.equal(nodes(ui.render(), n => n.type === 'header').length, 1);
  assert.ok(button(ui.render(), 'Active'));
  ui.effects[0]();await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(text(ui.render()).includes('Loading streams and cards'));
  releaseInitial({data:streams});await new Promise(resolve=>setTimeout(resolve,0));
  let tree=ui.render();
  nodes(tree,n=>n.props.card?.id==='card')[0].props.onEdit({ detail: 0 });tree=ui.render();
  storedCard={...base,title:'Edited card'};
  const refresh=nodes(tree,n=>n.props.onCardUpdated)[0].props.onCardUpdated(storedCard);
  tree=ui.render();
  assert.ok(!text(tree).includes('Loading streams and cards'));
  assert.equal(nodes(tree,n=>n.type==='header').length,1);
  assert.equal(nodes(tree,n=>n.props.card?.id==='card')[0].props.card.title,'Edited card');
  assert.equal(nodes(tree,n=>n.props.onCardUpdated).length,1); // The editor also stays mounted.
  releaseRefresh(refreshFails?{error:{message:'Refresh failed'}}:{data:streams});
  await refresh;tree=ui.render();
  assert.ok(!text(tree).includes('Loading streams and cards'));
  assert.equal(nodes(tree,n=>n.type==='header').length,1);
  assert.deepEqual(notices.errors,refreshFails?['Refresh failed']:[]);
});

for(const action of ['complete','advance','drag']) test(`failed stale ${action} action reloads persisted state instead of leaving a reopened card on screen`, async () => {
  const notices=notifications();
  let persisted={...base};
  const source={id:'source',stream_id:'old-stream',base_title:'Walk',recurrence_timezone:'America/New_York'};
  const supabase={auth:{onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};},async getUser(){return {data:{user}};}},rpc(name){
    if(name==='save_card_with_undo') {
      persisted={...base,status:'complete',completed_at:new Date().toISOString()};
      return Promise.resolve({error:{message:'This card changed elsewhere. Refresh and try again.'}});
    }
    return Promise.resolve({error:null,data:0});
  },from(table){return {select(){return this;},eq(){return table==='streams'?this:Promise.resolve({data:table==='cards'?[persisted]:[source]});},async order(){return {data:streams};}};}};
  const ui=driver('app/page.tsx','default',{}, {
    '@/lib/supabase/client':{createClient:()=>supabase},sonner:notices.module,
    '@dnd-kit/core':{useSensors:()=>[],useSensor:()=>null,MouseSensor(){},TouchSensor(){},KeyboardSensor: class { static activators = []; },DndContext(){},DragOverlay(){},pointerWithin(){}},
  });
  ui.render();ui.effects[0]();await new Promise(resolve=>setTimeout(resolve,0));
  button(ui.render(),'All').props.onClick();
  const tree=ui.render();
  const log=console.error;console.error=()=>{};
  try {
    if(action==='drag') await nodes(tree,n=>typeof n.props?.onDragEnd==='function')[0].props.onDragEnd({active:{id:'card'},over:{id:'new-stream::research'}});
    else {
      const card=nodes(tree,n=>n.props.card?.id==='card')[0];
      await card.props[action==='complete'?'onComplete':'onAdvance']('card');
    }
  } finally {console.error=log;}
  const refreshed=nodes(ui.render(),n=>n.props.card?.id==='card')[0].props.card;
  assert.equal(refreshed.status,'complete');
  assert.ok(refreshed.completed_at);
  assert.deepEqual(notices.errors,['This card changed elsewhere. Refresh and try again.']);
});

for (const operation of ['create', 'edit', 'drag']) {
  for (const initial of ['backlog', 'priority_backlog', 'research', 'complete']) {
    for (const field of ['due_at', 'remind_at']) {
      test(`ordinary ${operation}: overdue ${field} refreshes promotion and respects ${initial}`, async () => {
        const notices = notifications(), calls = [];
        const future = new Date(); future.setDate(future.getDate() + 2);
        const past = new Date(); past.setDate(past.getDate() - 2);
        const card = { ...base, is_recurring: false, recurrence_source_id: null, status: initial,
          completed_at: initial === 'complete' ? new Date().toISOString() : null,
          due_at: null, remind_at: null, [field]: future.toISOString() };
        let persisted = operation === 'create' ? [] : [card];
        const supabase = {
          auth: { onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; }, async getUser() { return { data: { user } }; } },
          rpc(name, args) {
            calls.push(name);
            if (name === 'save_card_with_undo') {
              persisted = persisted.map(c => ({ ...c, ...args.p_changes }));
              // The transactional quick-action RPC includes promotion.
              persisted = persisted.map(c => ['backlog', 'priority_backlog'].includes(c.status) &&
                [c.due_at, c.remind_at].some(value => value && new Date(value).getTime() <= Date.now())
                ? { ...c, status: 'waiting' } : c);
              return Promise.resolve({ data: { card: persisted[0], undo_id: 'undo' }, error: null });
            }
            if (name === 'promote_due_cards') persisted = persisted.map(c => {
              const eligible = ['backlog', 'priority_backlog'].includes(c.status) &&
                [c.due_at, c.remind_at].some(value => value && new Date(value).getTime() <= Date.now());
              return eligible ? { ...c, status: 'waiting' } : c;
            });
            return Promise.resolve({ data: 0, error: null });
          },
          from(table) { return { select() { return this; },
            eq() { return table === 'streams' ? this : Promise.resolve({ data: table === 'cards' ? persisted : [] }); },
            async order() { return { data: streams }; },
          }; },
        };
        const ui = driver('app/page.tsx', 'default', {}, {
          '@/lib/supabase/client': { createClient: () => supabase }, sonner: notices.module,
          '@dnd-kit/core': { useSensors: () => [], useSensor: () => null, MouseSensor() {}, TouchSensor() {}, KeyboardSensor: class { static activators = []; }, DndContext() {}, DragOverlay() {}, pointerWithin() {} },
        });
        ui.render(); ui.effects[0](); await new Promise(resolve => setTimeout(resolve, 0));
        let tree = ui.render();
        button(tree,'All').props.onClick(); tree=ui.render();
        const callsBefore = calls.length;
        const saved = { ...card, [field]: past.toISOString() };
        persisted = [saved];
        if (operation === 'drag') {
          await nodes(tree, n => typeof n.props?.onDragEnd === 'function')[0].props.onDragEnd({ active: { id: card.id }, over: { id: `new-stream::${initial}` } });
        } else {
          if (operation === 'create') nodes(tree, n => n.props?.tooltip === 'Add a new card')[0].props.onPress();
          else nodes(tree, n => n.props.card?.id === card.id)[0].props.onEdit({ detail: 0 });
          tree = ui.render();
          const callback = operation === 'create' ? 'onCardCreated' : 'onCardUpdated';
          await nodes(tree, n => typeof n.props?.[callback] === 'function')[0].props[callback](saved);
        }
        const displayed = nodes(ui.render(), n => n.props.card?.id === card.id)[0].props.card;
        assert.equal(calls.slice(callsBefore).filter(name => name === (operation === 'drag' ? 'save_card_with_undo' : 'promote_due_cards')).length, 1);
        assert.equal(displayed.status, ['backlog', 'priority_backlog'].includes(initial) ? 'waiting' : initial);
        assert.equal(notices.errors.length, 0);
        if (operation === 'drag') {
          assert.equal(displayed.stream_id, 'new-stream');
          assert.deepEqual(notices.successes, []);
        }
      });
    }
  }
}

for (const action of ['complete','advance']) for (const fails of [false,true]) {
  test(`${action} toast Undo ${fails ? 'reports a conflict' : 'restores the card'} without re-promoting it`, async () => {
    const successes=[],errors=[],calls=[];
    let persisted={...base,is_recurring:false,recurrence_source_id:null,status:action==='advance'?'research':'waiting'};
    let before;
    const supabase={
      auth:{onAuthStateChange(){return {data:{subscription:{unsubscribe(){}}}};},async getUser(){return {data:{user}};}},
      async rpc(name,args){
        calls.push(name);
        if(name==='save_card_with_undo') {
          before={...persisted};persisted={...persisted,...args.p_changes,completed_at:args.p_changes.status==='complete'?new Date().toISOString():null};
          return {data:{card:persisted,undo_id:'token'}};
        }
        if(name==='undo_card_action') {
          assert.deepEqual(args,{p_undo_id:'token'});
          if(fails)return {error:{message:'This card changed since then'}};
          persisted=before;
        }
        return {data:0};
      },
      from(table){return {select(){return this;},eq(){return table==='streams'?this:Promise.resolve({data:table==='cards'?[persisted]:[]});},async order(){return {data:streams};}};},
    };
    const ui=driver('app/page.tsx','default',{}, {
      '@/lib/supabase/client':{createClient:()=>supabase},
      sonner:{toast:{success:(message,options)=>{successes.push({message,options});return 'toast';},error:message=>errors.push(message),loading:()=> 'pending',dismiss(){}}},
      '@dnd-kit/core':{useSensors:()=>[],useSensor:()=>null,MouseSensor(){},TouchSensor(){},KeyboardSensor: class { static activators = []; },DndContext(){},DragOverlay(){},pointerWithin(){}},
    });
    ui.render();ui.effects[0]();await new Promise(resolve=>setTimeout(resolve,0));
    button(ui.render(),'All').props.onClick();
    const tree=ui.render();
    await nodes(tree,n=>n.props.card?.id==='card')[0].props[action==='complete'?'onComplete':'onAdvance']('card');
    const notification=successes[0];
    assert.equal(notification.options.duration,8000);
    assert.equal(notification.options.action.label,'Undo');
    const changed={...persisted};
    const callsBefore=calls.length;
    await Promise.all([notification.options.action.onClick(),notification.options.action.onClick()]);
    assert.deepEqual(calls.slice(callsBefore),['undo_card_action']);
    const displayed=nodes(ui.render(),n=>n.props.card?.id==='card')[0].props.card;
    for (const [key,value] of Object.entries(fails?changed:before)) assert.deepEqual(displayed[key],value);
    assert.deepEqual(errors,fails?['This card changed since then']:[]);
    assert.equal(successes.at(-1).message,fails?notification.message:'Undone');
  });
}

for (const frequency of ['', 'daily', 'weekly']) {
  test(`creation requires explicit recurrence frequency and weekdays: ${frequency || 'unselected'}`, async () => {
    const calls=[];
    const supabase={auth:{async getUser(){return {data:{user}};}},rpc(name,args){calls.push({name,args});return {async single(){return {data:base};}};}};
    const ui=driver('components/AddCardModal.tsx','AddCardModal',{streams,onClose(){},onCardCreated(){}},
      {'@/lib/supabase/client':{createClient:()=>supabase},sonner:notifications().module});
    let tree=ui.render();
    nodes(tree,n=>n.type==='input' && n.props.type==='text')[0].props.onChange({target:{value:'Intentional repeat'}});
    nodes(tree,n=>n.type==='summary' && text(n).includes('Repeat'))[0].props.onClick({preventDefault(){}});
    tree=ui.render();
    assert.equal(nodes(tree,n=>n.props?.id==='card-frequency')[0].props.value,'');
    if(frequency) nodes(tree,n=>n.props?.id==='card-frequency')[0].props.onValueChange(frequency);
    tree=ui.render();
    await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
    assert.equal(calls.length,frequency==='daily'?1:0);
    if(frequency!=='daily') assert.match(text(ui.render()),frequency==='weekly'?/Choose at least one weekday/:/Choose how often/);
  });
}

test('opening and closing Repeat creates an ordinary card', async () => {
  let inserted;
  const supabase={auth:{async getUser(){return {data:{user}};}},from(){return {insert(value){inserted=value;return this;},select(){return this;},async single(){return {data:base};}};}};
  const ui=driver('components/AddCardModal.tsx','AddCardModal',{streams,onClose(){},onCardCreated(){}},
    {'@/lib/supabase/client':{createClient:()=>supabase},sonner:notifications().module});
  let tree=ui.render();
  nodes(tree,n=>n.type==='input' && n.props.type==='text')[0].props.onChange({target:{value:'One off'}});
  for(let i=0;i<2;i++) {nodes(tree,n=>n.type==='summary' && text(n).includes('Repeat'))[0].props.onClick({preventDefault(){}});tree=ui.render();}
  await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
  assert.equal(inserted.is_recurring,false);
});

for (const frequency of ['daily','every_n_days','weekly','monthly']) {
  test(`creation sets the ${frequency} default and allows the other mode`,async()=>{
    let saved;
    const supabase={auth:{async getUser(){return {data:{user}};}},rpc(name,args){saved=args;return {async single(){return {data:base};}};}};
    const ui=driver('components/AddCardModal.tsx','AddCardModal',{streams,onClose(){},onCardCreated(){}},
      {'@/lib/supabase/client':{createClient:()=>supabase},sonner:notifications().module});
    let tree=ui.render();
    const field=id=>nodes(tree,n=>n.props?.id===id)[0];
    nodes(tree,n=>n.type==='input' && n.props.type==='text')[0].props.onChange({target:{value:'Test schedule'}});
    nodes(tree,n=>n.type==='summary' && text(n).includes('Repeat'))[0].props.onClick({preventDefault(){}});
    tree=ui.render();
    field('card-frequency').props.onValueChange(frequency);
    tree=ui.render();
    assert.equal(field('card-repeat-mode').props.value,frequency==='every_n_days'?'completion':'calendar');
    const mode=frequency==='every_n_days'?'calendar':'completion';
    field('card-repeat-mode').props.onValueChange(mode);
    tree=ui.render();
    assert.equal(nodes(tree,n=>n.props?.['aria-label']==='Monday').length,0);
    assert.equal(field('card-month-day'),undefined);
    assert.equal(nodes(tree,n=>n.props?.['aria-describedby']==='card-stack-help')[0].props.disabled,mode==='completion');
    await nodes(tree,n=>n.type==='form')[0].props.onSubmit({preventDefault(){}});
    assert.equal(saved.p_repeat_mode,mode);
    assert.equal(saved.p_stack_missed,false);
    assert.equal(saved.p_weekdays,null);
    assert.equal(saved.p_month_day,null);
  });
}

function repeatDraft() {
  const calls = [];
  const supabase = {
    auth: { async getUser() { return { data: { user } }; } },
    rpc(name, args) { calls.push(args); return { async single() { return { data: base }; } }; },
  };
  const ui = driver('components/AddCardModal.tsx', 'AddCardModal', { streams, onClose() {}, onCardCreated() {} },
    { '@/lib/supabase/client': { createClient: () => supabase }, sonner: notifications().module });
  const field = id => nodes(ui.render(), node => node.props?.id === id)[0].props;
  field('card-title').onChange({ target: { value: 'Maintenance' } });
  nodes(ui.render(), n => n.type === 'summary' && text(n).includes('Repeat'))[0].props.onClick({ preventDefault() {} });
  return {
    ui, field,
    interval: value => field('card-interval').onChange({ target: { value: String(value) } }),
    async save() {
      await nodes(ui.render(), n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      return calls[0];
    },
  };
}

test('three months defaults to completion without requiring a date or selecting a monthly day', async () => {
  const { field, interval, save, ui } = repeatDraft();
  field('card-frequency').onValueChange('monthly');
  assert.equal(field('card-repeat-mode').value, 'calendar');
  interval(3);
  assert.equal(field('card-repeat-mode').value, 'completion');
  assert.match(text(ui.render()), /Starts today by default.*3 months after/);
  const request = await save();
  assert.equal(request.p_due_at, null);
  assert.equal(request.p_repeat_mode, 'completion');
  assert.equal(request.p_interval, 3);
  assert.equal(request.p_month_day, null);
  assert.equal(request.p_stack_missed, false);
});

test('explicit month day, stacking and mode choices take precedence over interval defaults', () => {
  for (const choice of ['pin', 'stack', 'mode']) {
    const { field, interval, ui } = repeatDraft();
    field('card-frequency').onValueChange('monthly');
    if (choice === 'pin') field('card-month-day').onValueChange('15');
    if (choice === 'stack') nodes(ui.render(), n => n.props?.['aria-describedby'] === 'card-stack-help')[0].props.onChange({ target: { checked: true } });
    if (choice === 'mode') {
      interval(3);
      field('card-repeat-mode').onValueChange('calendar');
    }
    interval(4);
    assert.equal(field('card-repeat-mode').value, 'calendar');
    assert.equal(field('card-month-day').value, choice === 'pin' ? '15' : '1');
  }
});

test('a Friday start leaves a 30-day repeat independent of the weekday', async () => {
  const { field, interval, save, ui } = repeatDraft();
  field('card-frequency').onValueChange('every_n_days');
  interval(30);
  const friday = '2026-12-18T00:00';
  field('card-due').onChange(friday);
  assert.match(text(ui.render()), /30 days after you complete or cancel/);
  assert.equal(field('card-due').label, 'First due date');
  const request = await save();
  assert.equal(request.p_due_at, new Date(friday).toISOString());
  assert.equal(request.p_weekdays, null);
  assert.equal(request.p_frequency, 'every_n_days');
  assert.equal(request.p_interval, 30);
  assert.equal(request.p_repeat_mode, 'completion');
});

test('choosing Thursday schedules a weekly calendar repeat with no manual first date', async () => {
  const { field, save, ui } = repeatDraft();
  field('card-frequency').onValueChange('weekly');
  nodes(ui.render(), n => n.props?.['aria-label'] === 'Thursday')[0].props.onChange({target: {checked: true}});
  const request = await save();
  assert.equal(request.p_repeat_mode, 'calendar');
  assert.deepEqual(request.p_weekdays, [4]);
  assert.equal(request.p_due_at, null);
});
