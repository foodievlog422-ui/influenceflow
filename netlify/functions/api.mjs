import { db, env, json, fail, getUser, createSession, sessionCookie, clearSessionCookie, assertSameOrigin, passwordHash, passwordMatches, randomState, sha256, encryptToken, accountForUser, metaFetch, audit } from './lib/core.mjs';

const redirect=(url,status=302)=>new Response(null,{status,headers:{Location:url,'Cache-Control':'no-store'}});
const appUrl=()=>env('PUBLIC_APP_URL')||'https://influenceflow.netlify.app';
const callbackUrl=()=>env('META_REDIRECT_URI')||`${appUrl()}/api/instagram/callback`;
const shortcodeFromUrl=value=>{try{const u=new URL(value);if(!['instagram.com','www.instagram.com'].includes(u.hostname))return null;return u.pathname.match(/^\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)\/?$/)?.[1]||null}catch{return null}};
const route=async(req)=>{
 const u=new URL(req.url); const p=u.pathname.replace(/^\/api/,'').replace(/\/$/,'')||'/'; const method=req.method;
 if(p==='/health'&&method==='GET') return json({ok:true,service:'InfluenceFlow API',mode:'meta-permissions-required'});
 if(p==='/auth/register'&&method==='POST'){
  assertSameOrigin(req); const b=await req.json(); const email=String(b.email||'').trim().toLowerCase(); const password=String(b.password||''); const name=String(b.name||'').trim().slice(0,80);
  if(!/^\S+@\S+\.\S+$/.test(email)||password.length<10||password.length>128) return fail('Enter a valid email and a password of at least 10 characters.');
  try{const r=await db().query('INSERT INTO app_users(email,password_hash,full_name) VALUES($1,$2,$3) RETURNING id,email,full_name',[email,await passwordHash(password),name]); const token=await createSession(r.rows[0]); return json({user:r.rows[0]},201,{'Set-Cookie':sessionCookie(token,new URL(req.url).protocol==='https:')});}
  catch(e){if(e.code==='23505')return fail('An account with this email already exists.',409);throw e;}
 }
 if(p==='/auth/login'&&method==='POST'){
  assertSameOrigin(req);const b=await req.json();const email=String(b.email||'').trim().toLowerCase();const r=await db().query('SELECT id,email,full_name,password_hash FROM app_users WHERE email=$1',[email]);
  if(!r.rows[0]||!await passwordMatches(String(b.password||''),r.rows[0].password_hash))return fail('Email or password is incorrect.',401);
  const user=r.rows[0];const token=await createSession(user);delete user.password_hash;return json({user},200,{'Set-Cookie':sessionCookie(token,new URL(req.url).protocol==='https:')});
 }
 if(p==='/auth/logout'&&method==='POST'){assertSameOrigin(req);return json({ok:true},200,{'Set-Cookie':clearSessionCookie(new URL(req.url).protocol==='https:')});}
 if(p==='/me'&&method==='GET'){const user=await getUser(req);if(!user)return fail('Sign in required.',401);return json({user});}
 if(p==='/instagram/connect'&&method==='GET'){
  const user=await getUser(req);if(!user)return fail('Sign in required.',401);
  const id=env('META_APP_ID');if(!id||!env('META_APP_SECRET'))return fail('Meta App ID and App Secret must be configured by the site owner.',503);
  const state=randomState();await db().query('INSERT INTO oauth_states(user_id,state_hash,expires_at) VALUES($1,$2,now()+interval \'10 minutes\')',[user.id,sha256(state)]);
  const url=new URL('https://www.instagram.com/oauth/authorize');url.searchParams.set('client_id',id);url.searchParams.set('redirect_uri',callbackUrl());url.searchParams.set('response_type','code');url.searchParams.set('scope',env('META_OAUTH_SCOPES')||'instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages');url.searchParams.set('state',state);return redirect(url.toString());
 }
 if(p==='/instagram/callback'&&method==='GET'){
  const code=u.searchParams.get('code');const state=u.searchParams.get('state');if(!code||!state)return redirect(`${appUrl()}/?instagram=cancelled`);
  const stateRow=await db().query('UPDATE oauth_states SET consumed_at=now() WHERE state_hash=$1 AND consumed_at IS NULL AND expires_at>now() RETURNING user_id',[sha256(state)]);if(!stateRow.rows[0])return redirect(`${appUrl()}/?instagram=invalid_state`);
  const form=new URLSearchParams({client_id:env('META_APP_ID'),client_secret:env('META_APP_SECRET'),grant_type:'authorization_code',redirect_uri:callbackUrl(),code});
  const exchange=await fetch('https://api.instagram.com/oauth/access_token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form});const shortToken=await exchange.json();if(!exchange.ok||!shortToken.access_token)throw new Error(shortToken.error_message||'Instagram token exchange failed.');
  const longUrl=new URL('https://graph.instagram.com/access_token');longUrl.searchParams.set('grant_type','ig_exchange');longUrl.searchParams.set('client_secret',env('META_APP_SECRET'));longUrl.searchParams.set('access_token',shortToken.access_token);
  const longRes=await fetch(longUrl);const longData=await longRes.json();const token=longData.access_token||shortToken.access_token;const profile=await metaFetch('me?fields=user_id,username',token);
  await db().query(`INSERT INTO instagram_accounts(user_id,instagram_user_id,username,encrypted_access_token,token_expires_at,status)
   VALUES($1,$2,$3,$4,now()+make_interval(secs=>$5),'connected')
   ON CONFLICT(user_id,instagram_user_id) DO UPDATE SET username=excluded.username,encrypted_access_token=excluded.encrypted_access_token,token_expires_at=excluded.token_expires_at,status='connected'`,[stateRow.rows[0].user_id,String(profile.user_id),profile.username,encryptToken(token),Number(longData.expires_in||shortToken.expires_in||5184000)]);
  await audit(stateRow.rows[0].user_id,'instagram.connected',{username:profile.username});return redirect(`${appUrl()}/?instagram=connected`);
 }
 const user=await getUser(req);if(!user)return fail('Sign in required.',401);
 if(p==='/instagram/status'&&method==='GET'){const r=await db().query("SELECT id,username,status,token_expires_at FROM instagram_accounts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",[user.id]);return json({account:r.rows[0]||null});}
 if(p==='/instagram/disconnect'&&method==='POST'){assertSameOrigin(req);await db().query("UPDATE instagram_accounts SET status='disconnected',encrypted_access_token=NULL,token_expires_at=NULL WHERE user_id=$1",[user.id]);await db().query("UPDATE message_jobs SET status='skipped',reason='Instagram account disconnected',updated_at=now() WHERE user_id=$1 AND status='pending'",[user.id]);await audit(user.id,'instagram.disconnected',{});return json({ok:true});}
 if(p==='/reels/analyze'&&method==='POST'){
  const b=await req.json();const shortcode=shortcodeFromUrl(String(b.url||''));if(!shortcode)return fail('Enter a valid Instagram Reel URL.');const account=await accountForUser(user.id);
  const media=await metaFetch(`${account.instagram_user_id}/media?fields=id,media_type,permalink,timestamp,caption&limit=100`,account.access_token);
  const item=(media.data||[]).find(x=>shortcodeFromUrl(x.permalink||'')===shortcode);
  if(!item)return fail('This Reel is not available through the connected account. Official access is limited to eligible media owned or managed by the connected professional account; third-party public Reels cannot be enumerated.',403);
  const comments=await metaFetch(`${item.id}/comments?fields=id,text,username,timestamp,from&limit=100`,account.access_token);
  const saved=await db().query(`INSERT INTO reels(user_id,instagram_account_id,reel_url,shortcode,media_id,access_status,comment_count,analyzed_at)
   VALUES($1,$2,$3,$4,$5,'accessible',$6,now()) RETURNING id`,[user.id,account.id,item.permalink||b.url,shortcode,item.id,(comments.data||[]).length]);
  let inserted=0;for(const c of comments.data||[]){const commentDate=c.timestamp?new Date(c.timestamp):null;const age=commentDate?Date.now()-commentDate.getTime():Infinity;const within7=Number.isFinite(age)&&age>=0&&age<=7*86400000;const scopedId=c.from?.id||null;
   await db().query(`INSERT INTO commenters(user_id,reel_id,instagram_scoped_user_id,username,comment_id,comment_text,commented_at,eligibility_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(user_id,comment_id) DO NOTHING`,[user.id,saved.rows[0].id,scopedId,c.username||null,c.id,c.text||'',commentDate,within7?'private_reply_eligible':'expired']);inserted++;}
  await audit(user.id,'reel.analyzed',{reel_id:saved.rows[0].id,comments:inserted});return json({reelId:saved.rows[0].id,commentCount:inserted,eligibility:"Only one eligible private reply per comment, within Meta messaging rules. No third-party Reel scraping."});
 }
 if(p==='/reels'&&method==='GET'){const r=await db().query('SELECT id,reel_url,shortcode,access_status,comment_count,analyzed_at,created_at FROM reels WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',[user.id]);return json({reels:r.rows});}
 if(p==='/commenters'&&method==='GET'){const reelId=u.searchParams.get('reelId');const r=await db().query(`SELECT c.id,c.username,c.comment_text,c.commented_at,c.eligibility_status FROM commenters c JOIN reels r ON r.id=c.reel_id WHERE c.user_id=$1 AND ($2::uuid IS NULL OR c.reel_id=$2) ORDER BY c.commented_at DESC LIMIT 300`,[user.id,reelId||null]);return json({commenters:r.rows});}
 if(p==='/campaigns'&&method==='GET'){const r=await db().query('SELECT id,name,reel_id,template,status,approved_at,created_at FROM campaigns WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[user.id]);return json({campaigns:r.rows});}
 if(p==='/campaigns'&&method==='POST'){
  const b=await req.json();const name=String(b.name||'').trim().slice(0,100);const template=String(b.template||'').trim().slice(0,1000);if(!name||template.length<2)return fail('Campaign name and message template are required.');
  const reelId=b.reelId||null;if(reelId){const owns=await db().query('SELECT id FROM reels WHERE id=$1 AND user_id=$2',[reelId,user.id]);if(!owns.rows[0])return fail('Reel not found.',404);}
  const r=await db().query("INSERT INTO campaigns(user_id,name,reel_id,template,status) VALUES($1,$2,$3,$4,'draft') RETURNING *",[user.id,name,reelId,template]);await audit(user.id,'campaign.created',{campaign_id:r.rows[0].id});return json({campaign:r.rows[0]},201);
 }
 const approve=p.match(/^\/campaigns\/([0-9a-f-]+)\/approve$/);
 if(approve&&method==='POST'){
  assertSameOrigin(req);const campaign=await db().query("SELECT * FROM campaigns WHERE id=$1 AND user_id=$2 AND status='draft'",[approve[1],user.id]);if(!campaign.rows[0])return fail('Draft campaign not found.',404);if(!campaign.rows[0].reel_id)return fail('Attach an analyzed Reel first.');
  await db().query("UPDATE campaigns SET status='approved',approved_at=now() WHERE id=$1",[approve[1]]);
  await db().query(`INSERT INTO consent_records(user_id,campaign_id,approval_version) VALUES($1,$2,'campaign-approval-v1')`,[user.id,approve[1]]);
  await db().query(`INSERT INTO message_jobs(user_id,campaign_id,commenter_id,status,reason)
   SELECT c.user_id,$1,c.id,'pending','approved campaign; private-reply eligibility checked at send time'
   FROM commenters c WHERE c.reel_id=$2 AND c.user_id=$3 AND c.eligibility_status='private_reply_eligible'
   AND c.instagram_scoped_user_id IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM suppression_records s WHERE s.user_id=c.user_id AND s.instagram_scoped_user_id=c.instagram_scoped_user_id)
   ON CONFLICT(campaign_id,commenter_id) DO NOTHING`,[approve[1],campaign.rows[0].reel_id,user.id]);
  await audit(user.id,'campaign.approved',{campaign_id:approve[1]});return json({ok:true,message:'Approved. Eligible comment replies have been queued. The worker will re-check the policy window and suppression list before sending.'});
 }
 if(p==='/suppression'&&method==='POST'){
  const b=await req.json();const id=String(b.instagramScopedUserId||'').trim();if(!id)return fail('A scoped Instagram user ID is required.');await db().query("INSERT INTO suppression_records(user_id,instagram_scoped_user_id,reason) VALUES($1,$2,'manual_opt_out') ON CONFLICT(user_id,instagram_scoped_user_id) DO NOTHING",[user.id,id]);await audit(user.id,'recipient.suppressed',{});return json({ok:true});
 }
 return fail('Route not found.',404);
};
export default async (req,context)=>{try{return await route(req)}catch(e){console.error('InfluenceFlow API error',e);return fail(e.message||'Unexpected server error.',e.status||500)}};
export const config={path:'/api/*',rateLimit:{action:'rate_limit',aggregateBy:['ip'],windowSize:60,windowLimit:60}};
