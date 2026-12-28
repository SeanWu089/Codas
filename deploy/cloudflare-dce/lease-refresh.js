import {applyDceJournalAction} from '../../src/dce-journal-transition.js';

// Must run in the same journal transaction as the write. The authenticated
// socket supplies actor. A refresh cannot acquire, change epochs or extend
// an already consumed expiry, even if a frame is repeated with another ID.
export function refreshDceLease({state,actor,config,now,payload,presentedTokenHash}){
  const current=state?.election?.authority?.lease;
  if(!current||current.ownerId!==actor||current.expiresAt<=now||
     current.expiresAt!==payload?.claim?.expiresAt||current.epoch!==payload?.observedEpoch)
    return null;
  const common={state,actor,config,now,payload,presentedTokenHash};
  if(applyDceJournalAction({...common,action:'verify-state'}).result!==true)return null;
  const r=applyDceJournalAction({...common,action:'renew'});
  if(!r.changed||r.result?.epoch!==current.epoch||r.result.ownerId!==actor||
     r.result.expiresAt<=current.expiresAt)return null;
  const {ownerId,epoch,expiresAt}=r.result;
  return {state:r.state,lease:{ownerId,epoch,expiresAt},remaining:current.expiresAt-now};
}
