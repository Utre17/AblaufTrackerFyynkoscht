// Offline regression tests. Run: node --test tests/auth-regression.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
function setup() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(id === 'view-new' ? ['active'] : []);
      elements.set(id, {style:{},value:'',textContent:'',disabled:false,
        classList:{add:x=>classes.add(x),remove:x=>classes.delete(x),contains:x=>classes.has(x)},
        focus(){},querySelectorAll(){return []}});
    }
    return elements.get(id);
  }
  const user={email:'test@example.invalid'};
  const session={user,access_token:'test'};
  const state={session:null,refresh:false,error:null,userError:null,response:null,writes:[],calls:[],alerts:[]};
  const client={
    auth:{
      async getSession(){state.calls.push('session');if(state.refresh){state.session=session;state.refresh=false;}return {data:{session:state.session},error:state.error};},
      async getUser(){state.calls.push('user');return {data:{user:state.session?.user},error:state.userError};},
      async signInWithPassword(){state.session=session;return {data:{session},error:null};},
      async signOut(){state.session=null;return {error:null};}
    },
    from(table){let action='read',payload,selected=false;const q={
      insert(p){action='insert';payload=p;return q;},
      update(p){action='update';payload=p;return q;},
      upsert(p){action='upsert';payload=p;return q;},
      eq(){return q;},select(){selected=true;return q;},single(){return q;},order(){return q;},
      then(resolve){if(action==='read')return Promise.resolve({data:[],error:null}).then(resolve);
        state.writes.push({table,action,payload});
        const r=state.response;state.response=null;
        return Promise.resolve(r||{data:selected?[{id:'p1'}]:null,error:null,status:200}).then(resolve);}
    };return q;}
  };
  const context={window:{APP_CONFIG:{SUPABASE_URL:'https://example.invalid',ANON_KEY:'test'},supabase:{createClient(_u,_k,opts){assert.equal(opts.auth.persistSession,true);assert.equal(opts.auth.autoRefreshToken,true);return client;}}},document:{getElementById:element,querySelectorAll:()=>[]},setTimeout:()=>1,clearTimeout(){},alert:m=>state.alerts.push(m)};
  // Execute the original application's functions without initializing network reads or DOM listeners.
  const boundary=source.indexOf('  // Events\n');
  assert.ok(boundary>0);
  vm.runInNewContext(source.slice(0,boundary)+'\nwindow.testAPI={saveItem,insertProduct,archiveItem,updateProductMeta,upsertProducts,signIn,signOut,renderAuthUI,requireWriteSession,setActiveView};})();',context);
  return {api:context.window.testAPI,state,session,element};
}
const delivery={product_id:'p1',received_on:'2026-12-22',expiry:'2027-01-01',qty:3};
test('anonymous writes are blocked across all five mutation paths', async()=>{
  const {api,state,element}=setup();
  for(const operation of [()=>api.saveItem(delivery),()=>api.insertProduct('Test'),()=>api.archiveItem('i1'),()=>api.updateProductMeta('p1',{min_required:7}),()=>api.upsertProducts([{name:'Test'}])]){
    await assert.rejects(operation,/erneut anmelden/);
  }
  assert.equal(state.writes.length,0);
  assert.equal(element('view-auth').classList.contains('active'),true);
});
test('authenticated inserts and edits check session and server user first',async()=>{
  const {api,state,session}=setup();state.session=session;
  await api.saveItem(delivery);await api.updateProductMeta('p1',{min_required:7});await api.archiveItem('i1');await api.insertProduct('Test');await api.upsertProducts([{name:'Test'}]);
  assert.equal(state.writes.length,5);
  assert.deepEqual(state.calls,Array(5).fill(['session','user']).flat());
});
test('SDK-refreshed session permits write',async()=>{
  const {api,state}=setup();state.refresh=true;await api.saveItem(delivery);assert.equal(state.writes.length,1);
});
test('401 routes to login, preserves draft and does not retry',async()=>{
  const {api,state,session,element}=setup();state.session=session;element('expiry').value=delivery.expiry;
  state.response={error:{code:'42501',message:'RLS'},status:401};
  await assert.rejects(()=>api.saveItem(delivery),/erneut anmelden/);
  assert.equal(state.writes.length,1);assert.equal(element('expiry').value,delivery.expiry);
  assert.equal(element('view-auth').classList.contains('active'),true);
  await api.signIn();assert.equal(element('view-new').classList.contains('active'),true);
  assert.equal(element('expiry').value,delivery.expiry);
});
test('failed refresh and revoked session block writes',async()=>{
  const {api,state,session}=setup();state.session=session;state.error={code:'refresh_token_not_found',status:400};
  await assert.rejects(()=>api.saveItem(delivery),/erneut anmelden/);state.error=null;state.userError={status:401};
  await assert.rejects(()=>api.saveItem(delivery),/erneut anmelden/);assert.equal(state.writes.length,0);
});
test('zero-row updates cannot be reported as success',async()=>{
  const {api,state,session}=setup();state.session=session;
  state.response={data:[],error:null,status:200};await assert.rejects(()=>api.updateProductMeta('p1',{}),/Kein Produkt aktualisiert/);
  state.response={data:[],error:null,status:200};await assert.rejects(()=>api.archiveItem('i1'),/Keine Charge aktualisiert/);
});
test('non-auth failure remains visible without retry or login redirect',async()=>{
  const {api,state,session,element}=setup();state.session=session;state.userError={status:503,message:'offline'};
  await assert.rejects(()=>api.saveItem(delivery),e=>e.message==='offline');assert.equal(state.writes.length,0);assert.equal(element('view-new').classList.contains('active'),true);
});
test('auth events update UI synchronously without nested API calls',()=>{
  const {api,state,session,element}=setup();api.renderAuthUI(session);assert.equal(element('btnNavLogin').style.display,'none');api.renderAuthUI(null);assert.equal(element('btnNavLogin').style.display,'');assert.equal(state.calls.length,0);
  assert.match(source,/onAuthStateChange\(\(_event, session\) => \{\s*renderAuthUI\(session\);\s*\}\)/);
});
