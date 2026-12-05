// Digital meal coupons: an organizer (ministry, hotel, event) issues coupons, guests claim them in Telegram, and
// staff scan a live QR code that changes every 30 seconds. A coupon can be redeemed once, only on its day.
// Coupons can carry a guest name or be nameless ("Guest 001"), so an organizer can just ask for 200 coupons.
import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto';

const reject=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I; 256 is a multiple of 32, so each draw is unbiased
const random=n=>Array.from(randomBytes(n),b=>ALPHABET[b%32]).join('');
const meals=['Breakfast','Lunch','Dinner'];
const WINDOW=30000;
export const day=(now=Date.now())=>new Date(now+7*36e5).toISOString().slice(0,10); // calendar day in Cambodia (UTC+7)
const clock=(t)=>new Date(t+7*36e5).toISOString().slice(11,16);
const cleanCode=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const text=(v,key,max=80,optional=false)=>{const s=typeof v==='string'?v.trim():'';if(!s&&optional)return '';if(!s||s.length>max)reject('Invalid '+key+'.');return s};

const key=()=>{const k=process.env.SESSION_SECRET||process.env.BOT_TOKEN;if(!k)reject('Coupons are not configured on this server.',503);return k};
const sign=(code,w)=>createHmac('sha256',key()).update('coupon:'+code+':'+w).digest('base64url').slice(0,10);
export function couponToken(code,now=Date.now()){const w=Math.floor(now/WINDOW);return code+'.'+w.toString(36)+'.'+sign(code,w)}
// Returns the coupon code for a fresh, genuine token, or null. Accepts the last ~90 seconds to allow for slow phones.
export function verifyToken(token,now=Date.now()){
 const [code,w36,sig]=String(token||'').split('.');if(!code||!w36||!sig||!/^[A-Z0-9]{4,16}$/.test(code))return null;
 const w=parseInt(w36,36),cur=Math.floor(now/WINDOW);if(!Number.isInteger(w)||w>cur+1||w<cur-3)return null;
 const want=sign(code,w);return want.length===sig.length&&timingSafeEqual(Buffer.from(want),Buffer.from(sig))?code:null;
}

// Failed attempts per person are limited so codes cannot be guessed or hammered (kind: 'claim' or 'redeem').
const misses=new Map();
function guard(user,kind,max,now=Date.now()){const k=kind+':'+user,hit=(misses.get(k)||[]).filter(t=>t>now-6e4);if(hit.length>=max)reject('Too many attempts. Wait a minute and try again.',429);misses.set(k,hit);return ()=>misses.get(k).push(now)}
async function guarded(user,kind,max,now,work){const miss=guard(user,kind,max,now);try{return await work()}catch(e){if(e.status!==503)miss();throw e}}

const status=(c,today)=>c.void?'void':c.used_at?'used':c.day<today?'expired':'valid';
const view=(c,today)=>({code:c.code,name:c.name,event:c.event,title:c.title,venue:c.venue,meal:c.meal,day:c.day,liveOnly:!!c.live_only,paused:!!c.paused,status:status(c,today),usedAt:c.used_at||null,claimed:!!c.claimed_by});
const record=(db,event,actor,action,code='',detail='')=>db.run('INSERT INTO meal_log(event,at,actor,action,code,detail) VALUES(?,?,?,?,?,?)',event,Date.now(),String(actor),action,code,String(detail).slice(0,200)).catch(()=>{});

export async function createEvent(db,owner,b){
 const day_=text(b.day,'date',10);if(!/^\d{4}-\d{2}-\d{2}$/.test(day_)||Number.isNaN(Date.parse(day_+'T00:00:00Z')))reject('Choose a valid date.');
 if(!meals.includes(b.meal))reject('Choose breakfast, lunch or dinner.');
 if((await db.get('SELECT COUNT(*) AS n FROM meal_events WHERE owner=?',owner)).n>=100)reject('Event limit reached.');
 const row={id:random(8),title:text(b.title,'title'),venue:text(b.venue,'venue',80,true),staff:random(12)};
 await db.run('INSERT INTO meal_events(id,owner,title,venue,meal,day,live_only,staff_key,created) VALUES(?,?,?,?,?,?,?,?,?)',row.id,owner,row.title,row.venue,b.meal,day_,b.liveOnly===false?0:1,row.staff,Date.now());
 return {id:row.id};
}
async function ownEvent(db,owner,id){const e=await db.get('SELECT * FROM meal_events WHERE id=? AND owner=?',cleanCode(id),owner);if(!e)reject('Event not found.',404);return e}
const stats=(db,id)=>db.get('SELECT COUNT(*) AS issued,COALESCE(SUM(CASE WHEN claimed_by IS NOT NULL THEN 1 ELSE 0 END),0) AS claimed,COALESCE(SUM(CASE WHEN used_at IS NOT NULL THEN 1 ELSE 0 END),0) AS used,COALESCE(SUM(void),0) AS voided FROM meal_coupons WHERE event=?',id);
const eventView=async(db,e)=>({id:e.id,title:e.title,venue:e.venue,meal:e.meal,day:e.day,liveOnly:!!e.live_only,paused:!!e.paused,staffKey:e.staff_key,stats:await stats(db,e.id)});

export async function myEvents(db,user){
 const owned=await db.all('SELECT * FROM meal_events WHERE owner=? ORDER BY day DESC,created DESC LIMIT 100',user);
 const staffed=await db.all('SELECT e.id,e.title,e.venue,e.meal,e.day FROM meal_events e JOIN meal_staff s ON s.event=e.id WHERE s.user_id=? AND e.owner<>? ORDER BY e.day DESC LIMIT 100',user,user);
 return {owned:await Promise.all(owned.map(e=>eventView(db,e))),staffed};
}
export async function eventDetail(db,owner,id){
 const e=await ownEvent(db,owner,id),rows=await db.all('SELECT * FROM meal_coupons WHERE event=? ORDER BY created,name LIMIT 5000',e.id),today=day();
 const log=await db.all('SELECT at,action,code,detail FROM meal_log WHERE event=? ORDER BY id DESC LIMIT 100',e.id);
 return {...await eventView(db,e),log,coupons:rows.map(c=>({code:c.code,name:c.name,claimed:!!c.claimed_by,usedAt:c.used_at||null,status:status({...c,day:e.day},today)}))};
}
// Either a list of names, or a quantity of nameless coupons ("Guest 001", "Guest 002", ...).
export async function issue(db,owner,id,names,count){
 const e=await ownEvent(db,owner,id),have=(await db.get('SELECT COUNT(*) AS n FROM meal_coupons WHERE event=?',e.id)).n;
 let list;
 if(Array.isArray(names)&&names.length)list=names.map(n=>text(typeof n==='string'?n.replace(/\s+/g,' '):n,'name',60));
 else{const n=Number(count);if(!Number.isInteger(n)||n<1||n>500)reject('Add 1 to 500 coupons at a time.');list=Array.from({length:n},(_,i)=>'Guest '+String(have+i+1).padStart(3,'0'))}
 if(list.length>500)reject('Add 1 to 500 coupons at a time.');
 if(have+list.length>5000)reject('An event can have at most 5,000 coupons.');
 const out=[];await db.tx(async t=>{for(const name of list){const code=random(10);await t.run('INSERT INTO meal_coupons(code,event,name,created) VALUES(?,?,?,?)',code,e.id,name,Date.now());out.push({code,name})}});
 await record(db,e.id,owner,'issue','',list.length+(Array.isArray(names)&&names.length?' named':' nameless'));
 return out;
}
export async function manage(db,owner,id,code,action){
 const e=await ownEvent(db,owner,id),c=await db.get('SELECT * FROM meal_coupons WHERE code=? AND event=?',cleanCode(code),e.id);if(!c)reject('Coupon not found.',404);
 if(action==='void')await db.run('UPDATE meal_coupons SET void=1 WHERE code=?',c.code);
 else if(action==='restore')await db.run('UPDATE meal_coupons SET void=0 WHERE code=?',c.code);
 else if(action==='unclaim'){if(c.used_at)reject('This coupon was already used.',409);await db.run('UPDATE meal_coupons SET claimed_by=NULL,claimed_at=NULL WHERE code=?',c.code)}
 else if(action==='undo'){if(!c.used_at)reject('This coupon has not been used.',409);await db.run('UPDATE meal_coupons SET used_at=NULL,used_by=NULL WHERE code=?',c.code)}
 else reject('Unknown action.',404);
 await record(db,e.id,owner,action,c.code,c.name);return {ok:true};
}
// Closing stops all redemptions for the event (for example if a phone with staff access is lost); reopening resumes them.
export async function setPaused(db,owner,id,paused){const e=await ownEvent(db,owner,id);await db.run('UPDATE meal_events SET paused=? WHERE id=?',paused?1:0,e.id);await record(db,e.id,owner,paused?'pause':'resume');return {ok:true}}
// Removes every staff member and replaces the staff link, so an old link stops working.
export async function resetStaff(db,owner,id){const e=await ownEvent(db,owner,id),staffKey=random(12);
 await db.tx(async t=>{await t.run('DELETE FROM meal_staff WHERE event=?',e.id);await t.run('UPDATE meal_events SET staff_key=? WHERE id=?',staffKey,e.id)});await record(db,e.id,owner,'reset staff');return {staffKey}}

const joined='SELECT c.*,e.title,e.venue,e.meal,e.day,e.live_only,e.paused,e.owner FROM meal_coupons c JOIN meal_events e ON e.id=c.event';
export async function claim(db,user,code,now=Date.now()){
 return guarded(user,'claim',10,now,async()=>{
 const c=await db.get(joined+' WHERE c.code=?',cleanCode(code));if(!c||c.void)reject('Coupon not found.',404);
 if(c.used_at)reject('This coupon has already been used.',409);
 const done=await db.run('UPDATE meal_coupons SET claimed_by=?,claimed_at=? WHERE code=? AND (claimed_by IS NULL OR claimed_by=?)',user,Date.now(),c.code,user);
 if(!done.changes)reject('This coupon was already claimed by someone else. Ask the organizer to reset it.',409);
 return view({...c,claimed_by:user},day(now));
 });
}
export async function mine(db,user,now=Date.now()){const today=day(now);return (await db.all(joined+' WHERE c.claimed_by=? ORDER BY e.day DESC,c.created DESC LIMIT 100',user)).map(c=>view(c,today))}
export async function tokenFor(db,user,code,now=Date.now()){
 const c=await db.get(joined+' WHERE c.code=? AND c.claimed_by=?',cleanCode(code),user);if(!c)reject('Coupon not found.',404);
 if(c.void||c.used_at||c.day<day(now))reject('This coupon can no longer be used.',409);
 return {token:couponToken(c.code,now),refresh:20};
}
export async function joinStaff(db,user,staffKey,now=Date.now()){
 return guarded(user,'claim',10,now,async()=>{
 const e=await db.get('SELECT id,title,owner FROM meal_events WHERE staff_key=?',cleanCode(staffKey));if(!e)reject('Staff link is not valid.',404);
 if(e.owner!==user){await db.run('INSERT INTO meal_staff(event,user_id) VALUES(?,?) ON CONFLICT DO NOTHING',e.id,user);await record(db,e.id,user,'staff joined')}
 return {id:e.id,title:e.title};
 });
}
export async function redeem(db,user,b,now=Date.now()){
 return guarded(user,'redeem',20,now,async()=>{
 const live=typeof b.token==='string'&&b.token.trim();let code=live?verifyToken(b.token.trim(),now):cleanCode(b.code);
 if(live&&!code)reject('This QR code has expired. Ask the guest to reopen their coupon.',410);
 const c=code&&await db.get(joined+' WHERE c.code=?',code);if(!c)reject('Coupon not found.',404);
 if(c.owner!==user&&!await db.get('SELECT 1 AS n FROM meal_staff WHERE event=? AND user_id=?',c.event,user))reject('Coupon not found.',404);
 if(c.paused)reject('This event is paused by the organizer.',409);
 if(c.live_only&&!live)reject('Scan the live QR code on the guest\'s phone. Typed codes are not accepted for this event.');
 if(c.void)reject('This coupon was cancelled.',409);
 if(c.day!==day(now))reject('This coupon is for '+c.day+', not today.',409);
 if(c.used_at)reject('Already used today at '+clock(c.used_at)+' ('+c.name+').',409);
 const done=await db.run('UPDATE meal_coupons SET used_at=?,used_by=? WHERE code=? AND used_at IS NULL AND void=0',now,user,c.code);
 if(!done.changes)reject('Already used.',409);
 await record(db,c.event,user,'redeem',c.code,c.name);
 return {ok:true,name:c.name,title:c.title,meal:c.meal,at:clock(now),customer:c.claimed_by};
 });
}

// Routes under /api/coupons/<action>, called with the authenticated user.
export async function couponApi(db,user,action,method,body,query){
 const post=method==='POST',id=query.get('id')||body?.id;
 switch(action){
 case 'events':return post?createEvent(db,user,body):myEvents(db,user);
 case 'event':return eventDetail(db,user,id);
 case 'issue':if(post)return issue(db,user,body.id,body.names,body.count);break;
 case 'manage':if(post)return manage(db,user,body.id,body.code,body.action);break;
 case 'pause':if(post)return setPaused(db,user,body.id,!!body.paused);break;
 case 'resetStaff':if(post)return resetStaff(db,user,body.id);break;
 case 'claim':if(post)return claim(db,user,body.code);break;
 case 'mine':return mine(db,user);
 case 'token':return tokenFor(db,user,query.get('code'));
 case 'staff':if(post)return joinStaff(db,user,body.key);break;
 case 'redeem':if(post)return redeem(db,user,body);break;
 }
 reject('Not found.',404);
}
