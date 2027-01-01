import {FlintError} from '@flintpay/sdk';
export type AppError={kind:'validation'|'conflict'|'auth'|'not_found'|'rate_limited'|'unavailable'|'unknown_outcome'|'bug';code:string;message_key:string;request_id?:string;params?:Record<string,number>};
// Next.js bundles pages and route handlers separately, and each bundle gets its own copy of this class.
// The shared runtime can throw either copy, so recognize both.
const localError=Symbol.for('flint-example.local-error');
export class LocalError extends Error {
  code:string;status:number;readonly [localError]=true;
  constructor(code:string,status=400){super(code);this.code=code;this.status=status;}
  static [Symbol.hasInstance](value:unknown):boolean{return typeof value==='object'&&value!==null&&localError in value;}
}
export function errorStatus(error:unknown):number{return error instanceof FlintError ? error.code==='invalid_input'?400:error.status??503 : error instanceof LocalError ? error.status : 500;}
/** Whether a payment may still go through. Until Flint says it changed nothing, read the order before paying again. */
export function paymentUnknown(error:unknown):boolean{return error instanceof FlintError?error.outcome==='unknown':!(error instanceof LocalError);}
/**
 * Whether Flint answered a payment with a refusal, so the order shows if anything went through. An answer that asks for
 * the same request again, such as a rate limit, says so only while every try was answered: a lost one may still be running.
 */
export function refusedPayment(error:unknown,lost:boolean):error is FlintError{
  if(!(error instanceof FlintError)||error.unanswered||!error.status||error.status>=500||[401,403].includes(error.status))return false;
  return error.retry!=='same_request'||error.status===429&&!lost;
}
/**
 * Whether any other step may still take effect. Once Flint answers with a refusal that the same key only repeats, the
 * step is over, even if Flint can't promise that nothing changed. The next read shows what did.
 */
export function unknownOutcome(error:unknown):boolean{return paymentUnknown(error)&&!(error instanceof FlintError&&error.retry!=='same_request'&&(error.status??500)<500);}

/** Where an error came from, for conditions whose public code is shared by several refusals. */
export type ErrorScope='payment'|'verification'|'delivery'|'loyalty';
export function scopeOfPath(path:string):ErrorScope|undefined{
  if(/\/(pay|resume|cancel-attempt|attempt)$/.test(path))return 'payment';
  if(/\/(verification(\/confirm)?|verify-email\/(send|confirm))$/.test(path))return 'verification';
  if(/\/(delivery\/quote|delivery\/select|pickup-locations)$/.test(path))return 'delivery';
  if(/\/loyalty\/(apply|remove)$/.test(path))return 'loyalty';
}

/**
 * The condition a Flint error stands for, under the names this app's copy and flows use.
 * Flint publishes shared codes (VERSION_CONFLICT, ACTION_NOT_ALLOWED, ...) and tells refusals apart by
 * reason, request field and resource, so a refusal several routes share is named only in its scope.
 */
export function condition(error:unknown,scope?:ErrorScope):string|undefined{
  if(!(error instanceof FlintError))return error&&typeof error==='object'&&'code'in error&&typeof error.code==='string'?error.code:undefined;
  const {code:detail,reason,param=error.param,resource_type}=error.details[0]??{};
  switch(error.code){
    case 'VERSION_CONFLICT':return param==='expected_delivery_selection_id'?'DELIVERY_SELECTION_CHANGED':param?.startsWith('replace_')?error.code:'ORDER_CHANGED_REFRESH_REQUIRED';
    case 'LIMIT_EXCEEDED':return scope==='payment'&&error.status===409?'GIFT_CARD_INSUFFICIENT_VALUE':scope==='loyalty'?'LOYALTY_POINTS_INSUFFICIENT':error.code;
    case 'PROMOTION_DECLINED':return scope==='loyalty'?'LOYALTY_REWARD_NOT_ELIGIBLE':error.code;
    case 'DELIVERY_REQUOTE_REQUIRED':return reason==='quote_expired'?'DELIVERY_QUOTE_EXPIRED':reason==='selection_changed'?'DELIVERY_SELECTION_CHANGED':'DELIVERY_QUOTE_STALE';
    case 'PAYMENT_ATTEMPT_ACTIVE':return 'ORDER_PAYMENT_ATTEMPT_ACTIVE';
    // Card-testing protection: too many unsuccessful card payments for this checkout, card or email within the hour.
    // Its Retry-After runs to the end of that window, unlike a short burst limit.
    case 'RATE_LIMIT_EXCEEDED':return scope==='payment'&&(Number(error.headers?.get('Retry-After'))>60||Number(error.headers?.get('Retry-After-Ms'))>60_000)?'CARD_ATTEMPTS_LIMITED':error.code;
    case 'OPERATION_IN_PROGRESS':return scope==='payment'?'PAYMENT_ATTEMPT_STILL_PROCESSING':error.code;
    case 'PAYMENT_OPTION_UNAVAILABLE':return reason==='action_window_too_short'?'PAYMENT_ACTION_WINDOW_TOO_SHORT':error.code;
    case 'ACTION_NOT_ALLOWED':
      if(reason==='terminal_status'&&resource_type==='checkout_session')return 'CHECKOUT_SESSION_NOT_OPEN';
      // Applying or removing a reward. Flint tells the refusals apart by reason.
      if(scope==='loyalty'){
        const named:Record<string,string>={customer_verification_required:'LOYALTY_VERIFICATION_REQUIRED',customer_mismatch:'LOYALTY_CUSTOMER_MISMATCH',already_applied:'LOYALTY_REWARD_ALREADY_APPLIED',not_enrolled:'LOYALTY_NOT_ENROLLED',not_offered:'LOYALTY_NOT_OFFERED',customer_required:'LOYALTY_VERIFICATION_REQUIRED',unsupported_state:'LOYALTY_REWARD_UNAVAILABLE',redemption_disabled:'LOYALTY_REWARD_UNAVAILABLE'};
        if(reason&&named[reason])return named[reason];
      }
      if(scope==='payment'){
        if(reason==='terminal_status')return 'PAYMENT_SOURCE_UNAVAILABLE';
        if(reason==='unsupported_state')return 'PAYMENT_ATTEMPT_NOT_RESUMABLE';
        if(reason==='configuration_required'&&resource_type==='order')return 'ORDER_TAX_NOT_READY';
        // A subscription signup whose email belongs to an existing customer: the buyer confirms it with a code, then pays again.
        if(reason==='verification_required'&&param==='save_payment_method')return 'CUSTOMER_VERIFICATION_REQUIRED';
        // A reward on the order was applied by a checkout credential that confirmed an email, and this one hasn't.
        if(reason==='customer_verification_required')return 'LOYALTY_VERIFICATION_REQUIRED';
      }
      return error.code;
    case 'FORBIDDEN':return reason==='checkout_recovery_restricted'?'CHECKOUT_RECOVERY_RESTRICTED':reason==='checkout_session_payment_required'?'CHECKOUT_SESSION_PAYMENT_REQUIRED':error.code;
    case 'INVALID_REQUEST':
      if(param==='payment_intents'&&detail==='REQUIRED')return 'PAYMENT_LEG_SELECTION_REQUIRED';
      if(scope==='verification'&&param==='code'&&detail==='INVALID_VALUE')return 'CUSTOMER_VERIFICATION_CODE_INVALID';
      if(param==='timezone')return 'INVALID_TIMEZONE';
      // Flint saves a card with a number only for a US or Canadian mobile phone.
      if(param==='save_payment_method_phone')return 'SAVE_PHONE_INVALID';
      return error.code;
    case 'ALREADY_EXISTS':return param==='email'?'CUSTOMER_EMAIL_ALREADY_USED':error.code;
    case 'LIMIT_REACHED':
      if(reason==='saved_card_codes')return 'PAYMENT_METHOD_SAVE_CODE_LIMIT_REACHED';
      if(reason==='verification_codes')return 'CUSTOMER_VERIFICATION_RATE_LIMITED';
      // A sandbox that hasn't gone live emails only a few outside addresses a day, codes and receipts alike.
      if(reason==='sandbox_email_recipients')return 'SANDBOX_EMAIL_LIMIT_REACHED';
      if(reason==='loyalty_rewards_per_order')return 'LOYALTY_ONE_REWARD_PER_ORDER';
      return error.code;
    case 'SERVICE_UNAVAILABLE':
      // A 503 that says the outcome is unknown, or needs repair, is not the service refusing before it acted.
      if(reason==='outcome_unknown'||reason==='repair_required')return error.code;
      return scope==='verification'?'CUSTOMER_VERIFICATION_UNAVAILABLE':scope==='delivery'?'DELIVERY_SERVICE_UNAVAILABLE':error.code;
    default:return error.code;
  }
}

/** The balance and cost Flint names when a customer has too few points for a reward. */
export function pointsFacts(error:unknown):{available:number;required:number}|undefined{
  if(!(error instanceof FlintError))return undefined;
  const {available_points:available,required_points:required}=error.details[0]??{};
  return available!==undefined&&required!==undefined?{available,required}:undefined;
}

/** True when Flint refused the checkout credential because its session has ended. */
export function sessionEnded(error:unknown):boolean{
  if(!(error instanceof FlintError))return false;
  const reason=error.details[0]?.reason;
  return error.code==='INVALID_CREDENTIAL'&&(reason==='unknown'||reason==='session_ended')||condition(error)==='CHECKOUT_SESSION_NOT_OPEN';
}
export function appError(error:unknown,scope?:ErrorScope):AppError {
  const status=errorStatus(error);
  const code=error instanceof FlintError||error instanceof LocalError ? condition(error,scope)||'UNKNOWN_ERROR' : 'UNKNOWN_ERROR';
  const kind=code==='INVALID_PAGE_ORIGIN'?'bug':unknownOutcome(error)?'unknown_outcome':status===401?'auth':status===404?'not_found':status===429?'rate_limited':status===409?'conflict':status>=500?'unavailable':[400,402,403,422].includes(status)?'validation':'bug';
  const giftKeys:Record<string,string>={GIFT_CHALLENGE_EXPIRED:'gift_challenge_expired',GIFT_CHALLENGE_SESSION_CHANGED:'gift_card_apply_again',GIFT_CHALLENGE_CODE_CHANGED:'gift_card_apply_again',GIFT_CHALLENGE_ORDER_CHANGED:'gift_card_apply_again',GIFT_CARD_CHALLENGE_ORIGIN_REQUIRED:'gift_challenge_origin_required',GIFT_CARD_CHALLENGE_UNAVAILABLE:'gift_card_challenge_required',INVALID_PAGE_ORIGIN:'generic_error'};
  const params=code==='LOYALTY_POINTS_INSUFFICIENT'?pointsFacts(error):undefined;
  return {kind,code,message_key:giftKeys[code]??(code==='ORDER_CHANGED_REFRESH_REQUIRED'?'total_changed':code==='GIFT_CARD_CHALLENGE_REQUIRED'?'gift_card_challenge_required':code.toLowerCase()),request_id:error instanceof FlintError?error.requestId:undefined,...(params?{params}:{})};
}
