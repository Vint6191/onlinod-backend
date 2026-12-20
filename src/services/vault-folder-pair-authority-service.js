"use strict";
// No provider transport runs here. Each grant fences exactly one media/folder
// pair; physical execution is one-shot and every retry is a receipt/readback.
const { randomUUID } = require("node:crypto");
const { hashCanonicalJson: digest } = require("./realtime-receipt-hash");
const { runDbTransaction, lockDbAdvisoryXact } = require("./db-transaction-service");
const { publishMediaResult } = require("./media-entity-change-service");
const { lockCatalog } = require("./vault-catalog-authority");
const { touchCatalogWriter } = require("./vault-deletion-authority");
const { READBACK_VERSION, readbackBinding, validEvidence } = require("./vault-folder-readback");
const PROTOCOL = "VAULT_PAIR_INTENT_V1", GRANT_MS = 15_000;
const fail = (code, status = 409) => Object.assign(new Error(code), { code, status });
const iso = value => new Date(value).toISOString();
const sqlScope = i => [i.agencyId, i.creatorId];
function identity(i) {
  for (const key of ["agencyId","creatorId","deviceId","userId"]) if (typeof i[key]!=="string" || !i[key] || i[key].length>240) throw fail("VAULT_PAIR_IDENTITY_REQUIRED",400);
  if(i.protocol!==PROTOCOL) throw fail("VAULT_PAIR_PROTOCOL_REQUIRED",426);
}
function expectedPairs(values) {
  if(!Array.isArray(values)||!values.length||values.length>5000)throw fail("VAULT_PAIR_EXPECTED_REQUIRED",400);
  const rows=values.map(x=>({mediaId:String(x.mediaId||""),revision:x.revision})).sort((a,b)=>a.mediaId.localeCompare(b.mediaId));
  if(rows.some((x,n)=>!x.mediaId||x.mediaId.length>240||!Number.isSafeInteger(x.revision)||x.revision<0||(n&&rows[n-1].mediaId===x.mediaId)))throw fail("VAULT_PAIR_EXPECTED_INVALID",400);
  return rows;
}
function envelope(i, extra={}) { return {ok:true,protocol:PROTOCOL,protocolVersion:1,creatorId:i.creatorId,...(i.folderId?{folderId:i.folderId}:{}),...(i.intentId?{intentId:i.intentId}:{}),...extra}; }
async function now(tx) { return new Date((await tx.$queryRawUnsafe('SELECT clock_timestamp() AS now'))[0].now); }
async function transaction(i, work, { historicalReceipt = false, readOnly = false } = {}) {
  identity(i);
  return runDbTransaction(i.db||require("../prisma"),async tx=>{
    if (!historicalReceipt) {
    const creator=await tx.$queryRawUnsafe('SELECT id FROM "CreatorAccount" WHERE id=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL',i.creatorId,i.agencyId);
    if(!creator.length)throw fail("CREATOR_NOT_FOUND",404);
    if(i.authorize)await i.authorize(tx);
    }
    // Serialize with explicit media deletion before taking intent or pair
    // locks. No provider read or write occurs inside this transaction.
    if (!readOnly) {
      await lockCatalog(tx, i);
      await touchCatalogWriter(tx, i);
    }
    return work(tx);
  },{timeout:30000,maxWait:10000});
}
async function pairLocks(tx,i,ids) {
  for(const mediaId of [...new Set(ids)].sort())await lockDbAdvisoryXact({db:tx,key:JSON.stringify(["vault-folder",i.agencyId,i.creatorId,mediaId,i.folderId])});
}
// A client can capture revision zero before the first authority row exists.
// After deletion, never grant that old snapshot. Materialize a neutral head
// on both capture and prepare so a subsequent deletion also advances it.
async function fenceDeletedPairs(tx, i, ids) {
  await tx.$executeRawUnsafe(`INSERT INTO "VaultFolderPair"
      ("agencyId","creatorId","mediaId","folderId",revision,present)
    SELECT "agencyId","creatorId","mediaId",$3::text,1,NULL FROM "VaultAssetDeletion"
      WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($4::text[])
      ORDER BY "mediaId" ON CONFLICT DO NOTHING`, ...sqlScope(i), i.folderId, ids);
}
async function head(tx,i,mediaId,create=false) {
  if(create)await tx.$executeRawUnsafe(`INSERT INTO "VaultFolderPair"("agencyId","creatorId","mediaId","folderId",present)
    VALUES($1,$2,$3,$4,(SELECT CASE
      WHEN COALESCE("folderIds",'[]'::jsonb) ? $4 THEN true
      WHEN "folderMembershipKnown" IS DISTINCT FROM false THEN false ELSE NULL END
      FROM "CreatorMediaAsset" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 LIMIT 1)) ON CONFLICT DO NOTHING`,...sqlScope(i),mediaId,i.folderId);
  return (await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderPair" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4 FOR UPDATE',...sqlScope(i),mediaId,i.folderId))[0]||null;
}
async function intent(tx,i,checkDevice=true) {
  const row=(await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderIntent" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3',...sqlScope(i),i.intentId))[0];
  if(!row||row.folderId!==i.folderId)throw fail("VAULT_INTENT_NOT_FOUND",404);
  if(checkDevice&&(row.deviceId!==i.deviceId||row.userId!==i.userId))throw fail("VAULT_INTENT_ACTOR_MISMATCH",403);
  return row;
}
async function intentPair(tx,i,mediaId) {return (await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderIntentPair" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 AND "mediaId"=$4 FOR UPDATE',...sqlScope(i),i.intentId,mediaId))[0]||null;}
async function project(tx,i,mediaId,present) {
  // Atomic JSON update: mutations to another folder of this media cannot lose
  // one another through an application read/modify/write cycle.
  const rows=await tx.$queryRawUnsafe(`UPDATE "CreatorMediaAsset" SET "folderIds"=CASE WHEN $5 THEN
      CASE WHEN COALESCE("folderIds",'[]'::jsonb) ? $4 THEN "folderIds" ELSE COALESCE("folderIds",'[]'::jsonb)||jsonb_build_array($4::text) END
      ELSE COALESCE("folderIds",'[]'::jsonb)-$4::text END,"updatedAt"=clock_timestamp()
    WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 RETURNING "folderIds"`,...sqlScope(i),mediaId,i.folderId,present);
  if(rows.length){
    await tx.$executeRawUnsafe(`UPDATE "CreatorMediaAsset" SET
      "folderMembershipKnown"=CASE WHEN jsonb_array_length("folderIds")>0 THEN true ELSE "folderMembershipKnown" END,
      "sortingStatus"=CASE WHEN jsonb_array_length("folderIds")>0 THEN 'SORTED'
        WHEN "folderMembershipKnown" IS DISTINCT FROM false THEN 'UNSORTED' ELSE 'UNKNOWN' END
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3`,...sqlScope(i),mediaId);
    await publishMediaResult({db:tx,agencyId:i.agencyId,creatorId:i.creatorId,kind:"FOLDER_MEMBERSHIP",state:[{mediaId,folderIds:rows[0].folderIds}]});
  }
}
async function observation(tx,i,mediaId,revision) {
 return (await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderObservation" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4 AND revision=$5',...sqlScope(i),mediaId,i.folderId,revision))[0]||null;
}
async function snapshotFolderPairs(i) {return transaction(i,async tx=>{
  const ids=expectedPairs(i.mediaIds.map(mediaId=>({mediaId,revision:0}))).map(x=>x.mediaId);
  await pairLocks(tx,i,ids);
  await fenceDeletedPairs(tx,i,ids);
  const pairs=[];
  for(const mediaId of ids){const row=await head(tx,i,mediaId), conflict=row?await observation(tx,i,mediaId,row.revision):null;pairs.push({mediaId,revision:row?.revision||0,present:row?.present??null,blocked:row?.activeIntentId?{intentId:row.activeIntentId,status:"UNKNOWN",reason:"PREVIOUS_MEMBERSHIP_RESULT_UNKNOWN"}:conflict&&!conflict.resolution&&conflict.observedPresent!==row.present?{intentId:`observation:${row.revision}`,status:"UNKNOWN",reason:"CATALOG_OBSERVATION_REQUIRES_READBACK"}:null});}
  return envelope(i,{serverNow:iso(await now(tx)),pairs});
});}
async function prepareFolderIntent(i) {return transaction(i,async tx=>{
  if(!i.intentId||i.intentId.startsWith("observation:")||!i.folderId||!["add","remove"].includes(i.action))throw fail("VAULT_INTENT_INVALID",400);
  const expected=expectedPairs(i.expected),requestDigest=digest({folderId:i.folderId,action:i.action,expected,submissionId:i.submissionId||null});
  await lockDbAdvisoryXact({db:tx,key:JSON.stringify(["vault-intent",...sqlScope(i),i.intentId])});
  const existing=(await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderIntent" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3',...sqlScope(i),i.intentId))[0];
  if(existing){
    if(existing.requestDigest!==requestDigest||existing.deviceId!==i.deviceId||existing.userId!==i.userId)throw fail("VAULT_INTENT_BINDING_CONFLICT");
    const rows=await tx.$queryRawUnsafe('SELECT * FROM "VaultFolderIntentPair" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 ORDER BY "mediaId"',...sqlScope(i),i.intentId);
    return envelope(i,{serverNow:iso(await now(tx)),pairs:rows.map(r=>({mediaId:r.mediaId,revision:r.revision,status:r.state,...(r.acknowledgement?{acknowledgement:r.acknowledgement}:{}),...(r.resolution?{resolution:r.resolution}:{}),...(r.grantExpiresAt?{expiresAt:iso(r.grantExpiresAt)}:{})}))});
  }
  await pairLocks(tx,i,expected.map(x=>x.mediaId));
  await fenceDeletedPairs(tx,i,expected.map(x=>x.mediaId));
  const protectedIds = new Set(i.assertWritable ? await i.assertWritable(tx,expected.map(x=>x.mediaId)) || [] : []);
  const clock=await now(tx);
  const gate=(await tx.$queryRawUnsafe('SELECT * FROM "OfProviderRequestGatePermit" WHERE "permitId"=$1 AND "agencyId"=$2 AND "creatorId"=$3 AND "deviceId"=$4 AND "userId"=$5 AND capability=\'write\' AND "startedAt" IS NULL AND "canceledAt" IS NULL AND "expiresAt">$6',i.gatePermitId||"",i.agencyId,i.creatorId,i.deviceId,i.userId,clock))[0];
  if(!gate)throw fail("VAULT_GATE_PERMIT_REQUIRED");
  const expiresAt=new Date(Math.min(+clock+GRANT_MS,+new Date(gate.expiresAt)));
  await tx.$executeRawUnsafe('INSERT INTO "VaultFolderIntent"("agencyId","creatorId","intentId","folderId",action,"deviceId","userId","submissionId","gatePermitId","requestDigest",expected) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)',...sqlScope(i),i.intentId,i.folderId,i.action,i.deviceId,i.userId,i.submissionId||null,i.gatePermitId,requestDigest,JSON.stringify(expected));
  const pairs=[];
  for(const item of expected){
    const row=await head(tx,i,item.mediaId,true);
    const conflict=await observation(tx,i,item.mediaId,row.revision);
    const status=protectedIds.has(item.mediaId)?"SUPERSEDED":row.activeIntentId||conflict&&!conflict.resolution&&conflict.observedPresent!==row.present?"BLOCKED":row.revision!==item.revision?"SUPERSEDED":"GRANTED";
    const revision=status==="GRANTED"?row.revision+1:row.revision;
    if(status==="GRANTED")await tx.$executeRawUnsafe('UPDATE "VaultFolderPair" SET revision=$5,"activeIntentId"=$6,"updatedAt"=clock_timestamp() WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4',...sqlScope(i),item.mediaId,i.folderId,revision,i.intentId);
    await tx.$executeRawUnsafe('INSERT INTO "VaultFolderIntentPair"("agencyId","creatorId","intentId","mediaId",revision,state,"grantExpiresAt") VALUES($1,$2,$3,$4,$5,$6,$7)',...sqlScope(i),i.intentId,item.mediaId,revision,status==="GRANTED"?"UNKNOWN":status,status==="GRANTED"?expiresAt:null);
    pairs.push({mediaId:item.mediaId,revision,status,...(status==="GRANTED"?{expiresAt:iso(expiresAt)}:{reason:protectedIds.has(item.mediaId)?"MEDIA_LIBRARY_CUSTOM_PIPELINE_FOLDER_OWNED":status==="BLOCKED"?"PREVIOUS_MEMBERSHIP_RESULT_UNKNOWN":"VAULT_PAIR_REVISION_CHANGED"})});
  }
  return envelope(i,{serverNow:iso(clock),pairs});
});}
async function settleFolderIntent(i) {return transaction(i,async tx=>{
  const binding=await intent(tx,i),results=i.results;
  if(!Array.isArray(results)||!results.length||results.length>5000||new Set(results.map(x=>x.mediaId)).size!==results.length)throw fail("VAULT_RECEIPT_INVALID",400);
  await pairLocks(tx,i,results.map(x=>x.mediaId));
  const pairs=[];
  for(const result of [...results].sort((a,b)=>a.mediaId.localeCompare(b.mediaId))){
    if(!["APPLIED","UNKNOWN","UNUSED"].includes(result.outcome))throw fail("VAULT_RECEIPT_INVALID",400);
    const row=await intentPair(tx,i,result.mediaId);
    if(!row||row.revision!==result.revision||!row.grantExpiresAt)throw fail("VAULT_RECEIPT_BINDING_MISMATCH");
    if(result.outcome==="UNUSED"&&result.receipt?.reachedWire!==false)throw fail("VAULT_UNUSED_PROOF_REQUIRED",400);
    if(result.outcome==="APPLIED"&&!(Number(result.receipt?.status)>=200&&Number(result.receipt?.status)<300))throw fail("VAULT_SUCCESS_RECEIPT_REQUIRED",400);
    // UNKNOWN is an observation, not a final receipt. It cannot discard a later
    // exact response and never acknowledges a physical success.
    if(result.outcome==="UNKNOWN") {pairs.push({mediaId:result.mediaId,revision:result.revision,outcome:"UNKNOWN",status:row.state,accepted:true,projected:false});continue;}
    const receipt={outcome:result.outcome,receipt:result.receipt};
    if(row.receipt){if(digest(row.receipt)!==digest(receipt))throw fail("VAULT_RECEIPT_CONFLICT");pairs.push(row.acknowledgement);continue;}
    const current=await head(tx,i,result.mediaId),owns=current?.revision===row.revision&&current?.activeIntentId===i.intentId;
    if(owns&&result.outcome==="UNUSED") {
      const gate=(await tx.$queryRawUnsafe('SELECT "startedAt","canceledAt","expiresAt" FROM "OfProviderRequestGatePermit" WHERE "permitId"=$1',binding.gatePermitId))[0];
      const clock=await now(tx);
      if(!gate||gate.startedAt||(!gate.canceledAt&&+new Date(gate.expiresAt)>+clock))throw fail("VAULT_UNUSED_GATE_UNCONFIRMED");
    }
    const projected=Boolean(owns&&result.outcome==="APPLIED");
    if(owns)await tx.$executeRawUnsafe('UPDATE "VaultFolderPair" SET present=CASE WHEN $5::boolean IS NULL THEN present ELSE $5::boolean END,"activeIntentId"=NULL,"updatedAt"=clock_timestamp() WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4',...sqlScope(i),result.mediaId,i.folderId,projected?binding.action==="add":null);
    if(projected)await project(tx,i,result.mediaId,binding.action==="add");
    const ack={mediaId:result.mediaId,revision:result.revision,outcome:result.outcome,status:result.outcome,accepted:true,projected};
    await tx.$executeRawUnsafe('UPDATE "VaultFolderIntentPair" SET state=$5,receipt=$6::jsonb,acknowledgement=$7::jsonb,"updatedAt"=clock_timestamp() WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 AND "mediaId"=$4',...sqlScope(i),i.intentId,result.mediaId,result.outcome,JSON.stringify(receipt),JSON.stringify(ack));
    pairs.push(ack);
  }
  return envelope(i,{accepted:true,pairs});
}, { historicalReceipt: true });}
async function resolutionContext(tx,i){
  if(i.intentId===`observation:${i.revision}`){
    await pairLocks(tx,i,[i.mediaId]);const current=await head(tx,i,i.mediaId),row=await observation(tx,i,i.mediaId,i.revision),clock=await now(tx);
    if(!row)throw fail("VAULT_OBSERVATION_NOT_FOUND",404);
    if(!row.resolution&&(current?.revision!==i.revision||current.activeIntentId))throw fail("VAULT_RESOLUTION_SUPERSEDED");
    return {row,current,clock,observed:true};
  }
  await intent(tx,i,false);await pairLocks(tx,i,[i.mediaId]);const row=await intentPair(tx,i,i.mediaId),current=await head(tx,i,i.mediaId),clock=await now(tx);
  if(!row||row.revision!==i.revision)throw fail("VAULT_RESOLUTION_BINDING_MISMATCH");
  if(row.resolution)return {row,current,clock};
  if(!row.grantExpiresAt||current?.revision!==i.revision||current.activeIntentId!==i.intentId)throw fail("VAULT_RESOLUTION_SUPERSEDED");
  if(+clock<+new Date(row.grantExpiresAt))throw fail("VAULT_PHYSICAL_GRANT_ACTIVE");
  return {row,current,clock};
}
async function fenceFolderReadback(i){return transaction(i,async tx=>{
  const {row,clock,observed}=await resolutionContext(tx,i);if(row.resolution)return envelope(i,{resolved:true,resolution:row.resolution});
  if(i.readbackVersion!==READBACK_VERSION) throw fail("VAULT_READBACK_VERSION_REQUIRED",426);
  const resolutionFence=randomUUID();
  const binding=readbackBinding(i,resolutionFence);
  if(observed)await tx.$executeRawUnsafe('UPDATE "VaultFolderObservation" SET "resolutionFence"=$6,"resolutionFenceAt"=$7 WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4 AND revision=$5',...sqlScope(i),i.mediaId,i.folderId,i.revision,binding,clock);
  else await tx.$executeRawUnsafe('UPDATE "VaultFolderIntentPair" SET "resolutionFence"=$5,"resolutionFenceAt"=$6 WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 AND "mediaId"=$4',...sqlScope(i),i.intentId,i.mediaId,binding,clock);
  return envelope(i,{mediaId:i.mediaId,revision:i.revision,resolutionFence,readbackVersion:READBACK_VERSION,serverNow:iso(clock)});
});}
async function resolveFolderIntent(i){return transaction(i,async tx=>{
  if(typeof i.present!=="boolean"||!["READBACK","USER"].includes(i.resolution))throw fail("VAULT_RESOLUTION_INVALID",400);
  const {row,clock,observed}=await resolutionContext(tx,i);
  if(row.resolution){if(row.resolution.present!==i.present)throw fail("VAULT_RESOLUTION_CONFLICT");return envelope(i,{accepted:true,...row.resolution});}
  if(i.resolution==="READBACK"){
    if(!i.resolutionFence || !row.resolutionFenceAt || readbackBinding(i,i.resolutionFence)!==row.resolutionFence)
      throw fail("VAULT_READBACK_FENCE_REQUIRED");
    if(!validEvidence(i))throw fail("VAULT_READBACK_EVIDENCE_INVALID",400);
  } else if(i.evidence!==undefined || i.resolutionFence!==undefined)throw fail("VAULT_RESOLUTION_INVALID",400);
  const resolution={mediaId:i.mediaId,revision:i.revision+1,present:i.present,method:i.resolution,resolvedAt:iso(clock),userId:i.userId,deviceId:i.deviceId,
    ...(i.resolution==="READBACK"?{evidence:i.evidence}:{})};
  await tx.$executeRawUnsafe('UPDATE "VaultFolderPair" SET revision=revision+1,present=$5,"activeIntentId"=NULL,"updatedAt"=clock_timestamp() WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4',...sqlScope(i),i.mediaId,i.folderId,i.present);
  if(observed)await tx.$executeRawUnsafe('UPDATE "VaultFolderObservation" SET resolution=$6::jsonb WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=$3 AND "folderId"=$4 AND revision=$5',...sqlScope(i),i.mediaId,i.folderId,i.revision,JSON.stringify(resolution));
  else await tx.$executeRawUnsafe('UPDATE "VaultFolderIntentPair" SET state=\'RESOLVED\',resolution=$5::jsonb,"updatedAt"=clock_timestamp() WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 AND "mediaId"=$4',...sqlScope(i),i.intentId,i.mediaId,JSON.stringify(resolution));
  await project(tx,i,i.mediaId,i.present);
  return envelope(i,{accepted:true,...resolution});
});}
async function listBlockedFolderPairs(i){return transaction(i,async tx=>{
  let cursor=null;
  if(i.cursor){try{cursor=JSON.parse(Buffer.from(i.cursor,"base64url").toString("utf8"));}catch{throw fail("VAULT_CURSOR_INVALID",400);}
    if(!Array.isArray(cursor)||cursor.length!==2||cursor.some(x=>typeof x!=="string"||x.length>240))throw fail("VAULT_CURSOR_INVALID",400);}
  const rows=await tx.$queryRawUnsafe(`WITH waiting AS (
    SELECT p."mediaId",p."folderId",p.revision,p."activeIntentId" AS "intentId",i."createdAt",r."grantExpiresAt" AS "expiresAt",'PREVIOUS_MEMBERSHIP_RESULT_UNKNOWN' AS reason
    FROM "VaultFolderPair" p JOIN "VaultFolderIntent" i ON i."agencyId"=p."agencyId" AND i."creatorId"=p."creatorId" AND i."intentId"=p."activeIntentId"
    JOIN "VaultFolderIntentPair" r ON r."agencyId"=p."agencyId" AND r."creatorId"=p."creatorId" AND r."intentId"=p."activeIntentId" AND r."mediaId"=p."mediaId"
    WHERE p."agencyId"=$1 AND p."creatorId"=$2 AND p."activeIntentId" IS NOT NULL
    UNION ALL
    SELECT o."mediaId",o."folderId",o.revision,('observation:'||o.revision),o."observedAt",NULL::timestamp,'CATALOG_OBSERVATION_REQUIRES_READBACK'
    FROM "VaultFolderObservation" o JOIN "VaultFolderPair" p ON p."agencyId"=o."agencyId" AND p."creatorId"=o."creatorId" AND p."mediaId"=o."mediaId" AND p."folderId"=o."folderId" AND p.revision=o.revision
    WHERE o."agencyId"=$1 AND o."creatorId"=$2 AND o.resolution IS NULL AND p."activeIntentId" IS NULL AND o."observedPresent" IS DISTINCT FROM p.present)
    SELECT * FROM waiting WHERE $3::text IS NULL OR ("mediaId","folderId")>($3::text,$4::text) ORDER BY "mediaId","folderId" LIMIT 501`,...sqlScope(i),cursor?.[0]||null,cursor?.[1]||null);
  const hasMore=rows.length>500,pairs=rows.slice(0,500),last=pairs[pairs.length-1];
  return envelope(i,{serverNow:iso(await now(tx)),pairs:pairs.map(x=>({...x,creatorId:i.creatorId,status:"UNKNOWN"})),nextCursor:hasMore?Buffer.from(JSON.stringify([last.mediaId,last.folderId])).toString("base64url"):null});
}, { readOnly: true });}
// Positive observations only. They can complete membership for live items in
// the CURRENT R2 catalog, never create an asset or infer absence from a gap.
async function refreshDeliveryFolder(i) {
  return transaction(i, async tx => {
    const { readFolderState } = require("./vault-folder-revision");
    const s = await readFolderState(tx, i, !!i.proof);
    const { agencyId, creatorId, userId, deviceId, folderId, mediaIds } = i;
    const generation = s.generation;
    const live = generation ? await tx.creatorMediaAsset.count({where:{
      agencyId,creatorId,mediaId:{in:mediaIds},catalogGeneration:generation,catalogActive:true,
    }}) : 0;
    const needsCatalog = !generation || live !== mediaIds.length;
    const challenge = digest({agencyId,creatorId,userId,deviceId,folderId,mediaIds,
      generation,revision:s.revision,protocol:"VAULT_FOLDER_REFRESH_V1"});
    if (!i.proof) return envelope(i,{...s,needsCatalog,challenge});
    const { proof } = i;
    if (needsCatalog || folderId === "all" || proof.revision !== s.revision ||
        proof.generation !== generation || proof.challenge !== challenge ||
        proof.count < mediaIds.length || ["MEDIA_DELETED","FOLDER_BUSY"].includes(s.reason)) {
      throw fail("VAULT_REFRESH_SUPERSEDED");
    }
    await pairLocks(tx,i,mediaIds);
    // A catalog scan must never settle a disputed/removed pair. Only the
    // original readback protocol can close those conflicts.
    const conflict = await tx.$queryRawUnsafe(`SELECT 1 FROM "VaultFolderPair" p
      LEFT JOIN "VaultFolderObservation" o USING ("agencyId","creatorId","mediaId","folderId",revision)
      WHERE p."agencyId"=$1::text AND p."creatorId"=$2::text AND p."folderId"=$3::text
        AND (p."activeIntentId" IS NOT NULL OR (o."mediaId" IS NOT NULL AND o.resolution IS NULL
          AND o."observedPresent" IS DISTINCT FROM p.present)
          OR (p."mediaId"=ANY($4::text[]) AND p.present IS FALSE)) LIMIT 1`,agencyId,creatorId,folderId,mediaIds);
    if(conflict.length) throw fail("VAULT_MEMBERSHIP_RESOLUTION_REQUIRED");
    const changed = await tx.$queryRawUnsafe(`UPDATE "CreatorMediaAsset" SET
      "folderIds"=CASE WHEN "folderIds" ? $3::text THEN "folderIds"
        ELSE COALESCE("folderIds",'[]'::jsonb) || jsonb_build_array($3::text) END,
      "sortingStatus"='SORTED', "folderMembershipKnown"=true, "updatedAt"=clock_timestamp()
      WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($4::text[])
        AND "catalogGeneration"=$5::text AND "catalogActive"
        AND ("folderMembershipKnown" IS DISTINCT FROM true OR NOT COALESCE("folderIds" ? $3::text,false))
      RETURNING "mediaId","folderIds"`,agencyId,creatorId,folderId,mediaIds,generation);
    const after = await readFolderState(tx,i);
    if(!after.projected || after.generation!==generation) throw fail("VAULT_REFRESH_INCOMPLETE");
    if(changed.length) await publishMediaResult({db:tx,agencyId,creatorId,kind:"FOLDER_MEMBERSHIP",
      state:{folderId,revision:after.revision,generation,signature:proof.signature,changed}});
    return envelope(i,{...after,needsCatalog:false,refreshed:changed.length});
  },{readOnly:!i.proof});
}
module.exports={refreshDeliveryFolder,PROTOCOL,GRANT_MS,snapshotFolderPairs,prepareFolderIntent,settleFolderIntent,fenceFolderReadback,resolveFolderIntent,listBlockedFolderPairs};
