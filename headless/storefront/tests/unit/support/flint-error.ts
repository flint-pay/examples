import {FlintError} from '@flintpay/sdk';

const types:Record<number,string>={400:'validation_error',401:'authentication_error',403:'authorization_error',404:'not_found_error',409:'conflict_error',429:'rate_limit_error',503:'unavailable_error'};

/** A Flint error body: a public code with its first detail's reason, field and resource. */
export function flintErrorBody(status:number,code:string,detail:Record<string,unknown>={},remediation:Record<string,unknown>|null={retry:'none'}){
  return {outcome:status>=500||detail.reason==='outcome_unknown'||detail.reason==='repair_required'||code==='IDEMPOTENCY_KEY_IN_PROGRESS'?'unknown' as const:'not_applied' as const,type:types[status]??'internal_error',code,message:'Fixture refusal.',doc_url:`https://developers.withflintpay.com/docs/errors#${code.toLowerCase()}`,error_source:'integration',remediation,request_id:`req_${'0'.repeat(26)}`,details:[{code,message:'Fixture refusal.',...detail}]};
}

/** The FlintError the SDK raises for that body. */
export function flintError(status:number,code:string,detail:Record<string,unknown>={},remediation:Record<string,unknown>|null={retry:'none'}):FlintError{
  const body=flintErrorBody(status,code,detail,remediation);
  return new FlintError(body.message,{status,code,outcome:body.outcome,retry:remediation?.retry as FlintError['retry']??'none',param:typeof detail.param==='string'?detail.param:undefined,error:body});
}
