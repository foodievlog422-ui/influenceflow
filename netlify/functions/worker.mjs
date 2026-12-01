import { db, decryptToken, metaFetch, audit } from './lib/core.mjs';

export default async ()=>{
 let sent=0,skipped=0,failed=0,processed=0;
 for(let n=0;n<10;n++){
  const claim=await db().query(`UPDATE message_jobs SET status='processing',updated_at=now()
   WHERE id=(SELECT j.id FROM message_jobs j JOIN campaigns ca ON ca.id=j.campaign_id
    WHERE j.status='pending' AND ca.status='approved' ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
   RETURNING id,user_id,campaign_id,commenter_id`);
  if(!claim.rows[0])break;
  const jobId=claim.rows[0].id;processed++;
  try{
   const q=await db().query(`SELECT j.id job_id,j.user_id,j.commenter_id,c.comment_id,c.instagram_scoped_user_id,c.commented_at,c.eligibility_status,ca.template,ia.instagram_user_id,ia.encrypted_access_token
    FROM message_jobs j JOIN campaigns ca ON ca.id=j.campaign_id JOIN commenters c ON c.id=j.commenter_id JOIN reels r ON r.id=c.reel_id JOIN instagram_accounts ia ON ia.id=r.instagram_account_id
    WHERE j.id=$1 AND ca.status='approved' AND ia.status='connected'`,[jobId]);
   const row=q.rows[0];if(!row)throw new Error('Campaign or connected account is unavailable.');
   const age=Date.now()-new Date(row.commented_at).getTime();
   if(row.eligibility_status!=='private_reply_eligible'||age>7*86400000||!row.comment_id||!row.instagram_scoped_user_id){await db().query("UPDATE message_jobs SET status='skipped',reason='Not eligible for private reply or outside allowed window',updated_at=now() WHERE id=$1",[jobId]);skipped++;continue;}
   const suppression=await db().query('SELECT 1 FROM suppression_records WHERE user_id=$1 AND instagram_scoped_user_id=$2',[row.user_id,row.instagram_scoped_user_id]);if(suppression.rows[0]){await db().query("UPDATE message_jobs SET status='skipped',reason='Recipient is suppressed',updated_at=now() WHERE id=$1",[jobId]);skipped++;continue;}
   const duplicate=await db().query("SELECT 1 FROM message_jobs WHERE commenter_id=$1 AND status='sent' AND id<>$2",[row.commenter_id,jobId]);if(duplicate.rows[0]){await db().query("UPDATE message_jobs SET status='skipped',reason='A private reply was already sent for this comment',updated_at=now() WHERE id=$1",[jobId]);skipped++;continue;}
   const token=decryptToken(row.encrypted_access_token);
   const result=await metaFetch(`${row.instagram_user_id}/messages`,token,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recipient:{comment_id:row.comment_id},message:{text:row.template}})});
   await db().query("UPDATE message_jobs SET status='sent',provider_message_id=$2,reason='Private reply sent',updated_at=now() WHERE id=$1",[jobId,result.message_id||result.id||null]);await audit(row.user_id,'private_reply.sent',{job_id:jobId});sent++;
  }catch(e){console.error('Message job failed',jobId,e);await db().query("UPDATE message_jobs SET status='failed',reason=$2,updated_at=now() WHERE id=$1",[jobId,String(e.message||'Meta API error').slice(0,400)]);failed++;}
 }
 return Response.json({processed,sent,skipped,failed});
};
export const config={schedule:'*/5 * * * *'};
