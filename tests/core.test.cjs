const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'app.js'),'utf8');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
function between(start,end){const a=source.indexOf(start),b=source.indexOf(end,a);assert(a>=0&&b>a);return source.slice(a,b);}
const sandbox={Intl,Map,Set};
vm.createContext(sandbox);
vm.runInContext(between('const products =','let toastTimer;')+
 between('function sanitizeCart(', 'const savedFavorites')+
 between('function validOrder(', 'state.lastOrder =')+
 between('function orderPayload(', 'function downloadOrder(')+
 ';this.api={products,catalog,clampQuantity,sanitizeCart,validOrder,escape,orderPayload};',sandbox);
const {api}=sandbox;
const plain=v=>JSON.parse(JSON.stringify(v));
test('application parses and has no external runtime resources',()=>{
 new vm.Script(source);
 assert(!/<script[^>]+src=["']https?:/i.test(html));
 assert(!/@import|url\(\s*["']?https?:/i.test(fs.readFileSync(path.join(root,'style.css'),'utf8')));
 for(const match of html.matchAll(/(?:src|href)=["']([^"'#][^"']*)["']/g)){
   if(!match[1].includes('://')) assert(fs.existsSync(path.join(root,match[1])),match[1]);
 }
});
test('quantity stays between one and ten',()=>{
 for(const [v,e] of [[0,1],[-2,1],[1.8,1],[11,10],[Infinity,10],['oops',1],['3',3]]) assert.equal(api.clampQuantity(v),e);
});
test('cart rejects malformed and unknown values and caps counts',()=>{
 for(const v of [null,[],false,'oops']) assert.deepEqual(plain(api.sanitizeCart(v)),{});
 assert.deepEqual(plain(api.sanitizeCart({atlas:99,nova:2,arc:-1,unknown:1})),{atlas:10,nova:2});
 assert.deepEqual(plain(api.sanitizeCart({atlas:'2',nova:1.2})),{});
});
const order={number:'RL-20000101-ABCD',createdAt:'2000-01-01T00:00:00.000Z',items:[{id:'atlas',quantity:2},{id:'nova',quantity:1}]};
test('orders require a valid id, timestamp, unique known items and bounded counts',()=>{
 assert.deepEqual(plain(api.validOrder(order)),order);
 for(const bad of [null,{}, {...order,number:'<x>'},{...order,createdAt:'invalid'},{...order,items:[]},
 {...order,items:[{id:'other',quantity:1}]},{...order,items:[{id:'atlas',quantity:11}]},
 {...order,items:[{id:'atlas',quantity:1},{id:'atlas',quantity:2}]}]) assert.equal(api.validOrder(bad),null);
});
test('saved orders require real ISO timestamps and a matching Shanghai calendar date',()=>{
 const rollover={...order,number:'RL-20240301-A12Z',createdAt:'2024-02-29T16:00:00.000Z'};
 assert.deepEqual(plain(api.validOrder(rollover)),rollover);
 for(const bad of [
  {...order,number:[order.number]}, {...order,createdAt:[order.createdAt]},
  {...order,createdAt:0}, {...order,createdAt:'2000-01-01'},
  {...rollover,createdAt:'2024-02-30T00:00:00.000Z'},
  {...rollover,createdAt:'2024-02-29T15:59:59.999Z'},
  {...order,number:'RL-20001340-ABCD'}
 ]) assert.equal(api.validOrder(bad),null);
});
test('demo payload calculates 1398 plus 299 without trusting stored prices',()=>{
 const result=api.orderPayload({...order,total:1});
 assert.equal(result.type,'local-demo-order');assert.equal(result.currency,'CNY');
 assert.equal(result.total,1697);assert.equal(result.items[0].unitPrice,699);
});

// Exercise the actual checkout and reopen handlers without a browser profile.
function shop(localStorage) {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      id, addEventListener() {}, setAttribute() {}, querySelector() { return null; },
      insertAdjacentHTML(position, value) {
        assert.equal(position, 'afterbegin');
        this.innerHTML = value + this.innerHTML;
      },
      showModal() { this.open = true; }, close() { this.open = false; }
    });
    return elements.get(id);
  }
  const listeners = {};
  const document = {
    body: { classList: { add() {} } },
    getElementById: get, querySelectorAll: () => [],
    addEventListener(type, handler) { listeners[type] = handler; }
  };
  vm.runInNewContext(source, {
    localStorage, document, window: { addEventListener() {} }, location: { hash: '' },
    matchMedia: () => ({ matches: false }), crypto: { getRandomValues: bytes => bytes },
    setTimeout() {}, clearTimeout() {}
  });
  function click(id, dataset = {}) {
    listeners.click({ target: { closest: () => ({ id, dataset }) } });
  }
  return {
    get, click,
    checkout() {
      click('', { add: 'atlas' });
      click('checkout-button');
      click('generate-order');
      return get('order-content').innerHTML;
    },
    reopen() {
      click('last-order-button');
      return get('order-content').innerHTML;
    }
  };
}
const orderKey = 'replica-lab-order-v1';
const savedMessage = /记录已保存在当前浏览器/;
const unsavedMessage = /请在刷新前下载或复制/;
test('failed order writes keep the new order available without claiming it was saved', () => {
  const previous = JSON.stringify(order);
  const { data, storage } = sharedCart();
  data.set(orderKey, previous);
  let writes = 0;
  const page = shop({
    ...storage,
    setItem(key, value) {
      if (key === orderKey) { writes++; throw new Error('quota'); }
      storage.setItem(key, value);
    }
  });
  const created = page.checkout();
  assert.equal(writes, 1);
  assert.equal(data.get(orderKey), previous);
  assert.doesNotMatch(created, savedMessage);
  assert.match(created, unsavedMessage);
  assert.match(created, /下载订单记录/);
  assert.ok(!created.includes(order.number));
  assert.equal(page.reopen(), created);
});
test('a saved order survives reload and is checked again when reopened', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const created = shop(storage).checkout();
  assert.match(created, savedMessage);
  const page = shop(storage);
  assert.equal(page.reopen(), created);
  const get = storage.getItem;
  storage.getItem = () => { throw new Error('read failed'); };
  assert.match(page.reopen(), unsavedMessage);
  storage.getItem = get;
  assert.equal(page.reopen(), created);
  const copy = JSON.parse(data.get(orderKey));
  copy.items[0].quantity++;
  data.set(orderKey, JSON.stringify(copy));
  assert.doesNotMatch(page.reopen(), savedMessage);
  data.delete(orderKey);
  assert.match(page.reopen(), unsavedMessage);
});
test('disabled storage still allows checkout and review of the same order', () => {
  function denied() { throw new Error('storage disabled'); }
  const page = shop({ getItem: denied, setItem: denied });
  const created = page.checkout();
  assert.doesNotMatch(created, savedMessage);
  assert.match(created, unsavedMessage);
  assert.match(created, /查看订单数据/);
  assert.equal(page.reopen(), created);
});

const cartKey = 'replica-lab-cart-v1';
function sharedCart() {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  return { data, storage, cart: () => JSON.parse(data.get(cartKey) || '{}') };
}

test('a stale preview cannot clear another tab’s additions or replace a previous order', () => {
  const { data, storage, cart } = sharedCart();
  data.set(orderKey, JSON.stringify(order));
  const a = shop(storage), b = shop(storage);
  a.click('', { add: 'atlas' });
  a.click('checkout-button');
  b.click('', { add: 'nova' });
  assert.deepEqual(cart(), { atlas: 1, nova: 1 });
  a.click('generate-order');
  assert.equal(a.get('cart-dialog').open, true);
  assert.match(a.get('cart-content').innerHTML, /购物车已更新/);
  assert.equal(a.get('drawer-count').textContent, 2);
  assert.deepEqual(cart(), { atlas: 1, nova: 1 });
  assert.deepEqual(JSON.parse(data.get(orderKey)), order);
  a.click('generate-order');
  assert.deepEqual(JSON.parse(data.get(orderKey)), order);
  a.click('checkout-button');
  a.click('generate-order');
  assert.deepEqual(JSON.parse(data.get(orderKey)).items.map(i => i.id).sort(), ['atlas', 'nova']);
  assert.deepEqual(cart(), {});
});

test('quantity edits and removal from a stale drawer must be reviewed first', () => {
  const { data, storage, cart } = sharedCart();
  const a = shop(storage);
  a.click('', { add: 'atlas' });
  a.click('cart-button');
  for (const [count, action] of [[3, { quantity: 'atlas', step: '1', context: 'cart' }],
                                 [4, { remove: 'atlas' }]]) {
    data.set(cartKey, JSON.stringify({ atlas: count }));
    a.click('', action);
    assert.deepEqual(cart(), { atlas: count });
    assert.equal(a.get('drawer-count').textContent, count);
    assert.match(a.get('cart-content').innerHTML, /购物车已更新/);
  }
});

test('a quantity change before preview or confirmation never issues a stale order', () => {
  const { data, storage, cart } = sharedCart();
  const a = shop(storage);
  a.click('', { add: 'atlas' });
  data.set(cartKey, JSON.stringify({ atlas: 2 }));
  a.click('checkout-button');
  assert.equal(a.get('cart-dialog').open, true);
  a.click('checkout-button');
  data.set(cartKey, JSON.stringify({ atlas: 3 }));
  a.click('generate-order');
  assert.deepEqual(cart(), { atlas: 3 });
  assert.equal(data.has(orderKey), false);
  a.click('checkout-button');
  a.click('generate-order');
  assert.equal(JSON.parse(data.get(orderKey)).items[0].quantity, 3);
});

test('removing the storage key after preview leaves the cart empty and checkout disabled', () => {
  const { data, storage } = sharedCart();
  const page = shop(storage);
  page.click('', { add: 'atlas' });
  page.click('checkout-button');
  data.delete(cartKey);
  page.click('generate-order');
  assert.equal(data.has(orderKey), false);
  assert.equal(data.has(cartKey), false);
  assert.equal(page.get('checkout-button').disabled, true);
  assert.equal(page.get('drawer-count').textContent, 0);
});

test('a second checkout cannot repeat a cart already checked out in another tab', () => {
  const { data, storage } = sharedCart();
  const a = shop(storage);
  a.click('', { add: 'atlas' });
  a.click('checkout-button');
  const b = shop(storage);
  b.click('checkout-button');
  b.click('generate-order');
  const prior = data.get(orderKey);
  assert.ok(prior);
  a.click('generate-order');
  assert.equal(a.get('checkout-button').disabled, true);
  assert.equal(data.get(orderKey), prior);
});

test('product order and unrecognized keys do not invalidate an equivalent cart', () => {
  const { data, storage } = sharedCart();
  const page = shop(storage);
  page.click('', { add: 'atlas' });
  page.click('', { add: 'nova' });
  page.click('checkout-button');
  data.set(cartKey, JSON.stringify({ nova: 1, unknown: 4, atlas: 1 }));
  page.click('generate-order');
  assert.equal(JSON.parse(data.get(orderKey)).items.length, 2);
  assert.match(page.get('order-content').innerHTML, savedMessage);
});

test('a failed cart write preserves local edits and leaves the persisted cart untouched', () => {
  const { data, storage, cart } = sharedCart();
  data.set(cartKey, JSON.stringify({ atlas: 1 }));
  const page = shop(storage);
  const write = storage.setItem;
  storage.setItem = () => { throw Error('quota'); };
  page.click('', { add: 'nova' });
  storage.setItem = write;
  page.click('checkout-button');
  page.click('generate-order');
  assert.match(page.get('order-content').innerHTML, unsavedMessage);
  assert.match(page.get('order-content').innerHTML, /NOVA/i);
  assert.deepEqual(cart(), { atlas: 1 });
  assert.equal(data.has(orderKey), false);
});

test('losing read access at confirmation protects the shared cart and previous order', () => {
  const { data, storage, cart } = sharedCart();
  data.set(orderKey, JSON.stringify(order));
  const page = shop(storage);
  page.click('', { add: 'atlas' });
  page.click('checkout-button');
  const read = storage.getItem;
  storage.getItem = () => { throw Error('blocked'); };
  page.click('generate-order');
  storage.getItem = read;
  assert.deepEqual(cart(), { atlas: 1 });
  assert.deepEqual(JSON.parse(data.get(orderKey)), order);
  assert.match(page.get('cart-content').innerHTML, /当前页面/);
  page.click('checkout-button');
  page.click('generate-order');
  assert.match(page.get('order-content').innerHTML, unsavedMessage);
  assert.deepEqual(cart(), { atlas: 1 });
  assert.deepEqual(JSON.parse(data.get(orderKey)), order);
});

test('display escaping covers HTML-sensitive characters',()=>{
 assert.equal(api.escape('<>&"\''),'&lt;&gt;&amp;&quot;&#39;');
});
test('HTML identifiers are unique and PNGs have no text/EXIF metadata or trailing payload',()=>{
 const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);assert.equal(new Set(ids).size,ids.length);
 for(const name of ['atlas','nova','arc']){
  const data=fs.readFileSync(path.join(root,'assets',name+'.png'));
  assert(data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));
  let p=8,ended=false;
  while(p<data.length){
   const size=data.readUInt32BE(p),type=data.toString('ascii',p+4,p+8);
   // caBX holds reviewed C2PA generation provenance; preserve the original attribution.
   assert(['IHDR','IDAT','IEND','sRGB','gAMA','pHYs','caBX'].includes(type),'unexpected PNG chunk '+type);
   if(type==='caBX') assert(!/[A-Z]:[\\/]Users[\\/]|chatgpt\.site|appgprj_|localhost|127\.0\.0\.1/i.test(data.subarray(p+8,p+8+size).toString('utf8')));
   assert(p+size+12<=data.length);p+=size+12;
   if(type==='IEND'){ended=true;break;}
  }
  assert(ended);assert.equal(p,data.length);
 }
});
