import { protectRequest } from './abuse.js';

const COOKIE='__Host-clickerlab_admin';
const SESSION_SECONDS=8*60*60;
const NO_STORE={'Cache-Control':'no-store','Pragma':'no-cache'};
const json=(data,status=200,headers={})=>Response.json(data,{status,headers:{...NO_STORE,...headers}});
const equal=(a,b)=>{const x=new TextEncoder().encode(String(a)),y=new TextEncoder().encode(String(b));let diff=x.length^y.length;for(let i=0;i<Math.max(x.length,y.length);i++)diff|=(x[i]||0)^(y[i]||0);return diff===0;};
async function sign(secret,value){const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const bytes=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(value)));return [...bytes].map(v=>v.toString(16).padStart(2,'0')).join('');}
async function sessionToken(secret,expiry){return expiry+'.'+await sign(secret,'clickerlab-admin:'+expiry);}
async function authorized(request,env){if(!env.ADMIN_PASSWORD||env.ADMIN_PASSWORD.length<16)return false;const raw=request.headers.get('Cookie')||'';const match=raw.split(';').map(v=>v.trim()).find(v=>v.startsWith(COOKIE+'='));if(!match)return false;let token;try{token=decodeURIComponent(match.slice(COOKIE.length+1));}catch{return false;}const [expiry,signature,...rest]=token.split('.');if(rest.length||!/^\d{10}$/.test(expiry||'')||Number(expiry)<Math.floor(Date.now()/1000))return false;return equal(signature||'',await sign(env.ADMIN_PASSWORD,'clickerlab-admin:'+expiry));}
async function readInventory(DB){const read=(table,kind)=>DB.prepare(`SELECT i.id,i.name,i.stock,COALESCE((SELECT SUM(c.quantity) FROM order_components c JOIN orders o ON o.id=c.order_id WHERE c.kind=? AND c.component_id=i.id AND o.status IN ('creating','open')),0) AS reserved,MAX(0,i.stock-COALESCE((SELECT SUM(c.quantity) FROM order_components c JOIN orders o ON o.id=c.order_id WHERE c.kind=? AND c.component_id=i.id AND o.status IN ('creating','open')),0)) AS available FROM ${table} i ORDER BY i.id`).bind(kind,kind).all();const [keycaps,lights]=await Promise.all([read('keycaps','keycap'),read('lights','light')]);return {keycaps:keycaps.results,lights:lights.results};}
export async function admin(request,env,url){
  if(!url.pathname.startsWith('/api/admin/'))return null;
  if(env.REVIEWS_PREVIEW==='true')return json({error:'Admin access is disabled in review previews.'},503);
  if(!env.ADMIN_PASSWORD||env.ADMIN_PASSWORD.length<16)return json({error:'Admin login is not configured. Set the ADMIN_PASSWORD Worker secret.'},503);
  if(url.pathname==='/api/admin/login'){
    if(request.method!=='POST')return new Response('Method not allowed',{status:405});
    const guarded=await protectRequest(request,env,url.pathname);if(guarded instanceof Response)return guarded;
    let body;try{body=await guarded.request.json();}catch{return json({error:'Invalid request.'},400);}
    if(typeof body.password!=='string'||body.password.length>256||!equal(body.password,env.ADMIN_PASSWORD))return json({error:'Incorrect password.'},401);
    const expiry=Math.floor(Date.now()/1000)+SESSION_SECONDS,token=await sessionToken(env.ADMIN_PASSWORD,expiry);
    return json({ok:true},200,{'Set-Cookie':COOKIE+'='+encodeURIComponent(token)+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age='+SESSION_SECONDS});
  }
  if(!await authorized(request,env))return json({error:'Please log in again.'},401);
  if(url.pathname==='/api/admin/inventory'){
    if(request.method!=='GET')return new Response('Method not allowed',{status:405});
    try{return json(await readInventory(env.DB));}catch{return json({error:'Unable to load inventory.'},500);}
  }
  if(url.pathname==='/api/admin/logout'){
    if(request.method!=='POST')return new Response('Method not allowed',{status:405});
    const guarded=await protectRequest(request,env,url.pathname);if(guarded instanceof Response)return guarded;
    return json({ok:true},200,{'Set-Cookie':COOKIE+'=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'});
  }
  if(url.pathname==='/api/admin/adjust'){
    if(request.method!=='POST')return new Response('Method not allowed',{status:405});
    const guarded=await protectRequest(request,env,url.pathname);if(guarded instanceof Response)return guarded;
    let body;try{body=await guarded.request.json();}catch{return json({error:'Invalid request.'},400);}
    const {kind,id,delta}=body||{};
    if(!['keycap','light'].includes(kind)||!Number.isInteger(id)||id<1||id>(kind==='keycap'?19:5)||!Number.isInteger(delta)||delta===0||Math.abs(delta)>10000)return json({error:'Choose a valid inventory adjustment.'},400);
    const table=kind==='keycap'?'keycaps':'lights';
    try{
      const changed=await env.DB.prepare(`UPDATE ${table} SET stock=stock+? WHERE id=? AND stock+?>=(SELECT COALESCE(SUM(c.quantity),0) FROM order_components c JOIN orders o ON o.id=c.order_id WHERE c.kind=? AND c.component_id=? AND o.status IN ('creating','open')) RETURNING id,stock`).bind(delta,id,delta,kind,id).first();
      if(!changed){const item=await env.DB.prepare(`SELECT id,stock FROM ${table} WHERE id=?`).bind(id).first();if(!item)return json({error:'That inventory item was not found.'},404);return json({error:'Cannot reduce stock below the quantity reserved by unpaid checkouts.'},409);}
      return json(await readInventory(env.DB));
    }catch{return json({error:'Inventory could not be updated. Please try again.'},500);}
  }
  return json({error:'Not found.'},404);
}
