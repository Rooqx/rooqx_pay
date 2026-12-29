import type { Pay,PayConfig,RefundInput } from "@rooqx-pay/core/types";
export type Order={id:string;customer:string|null;session:string|null;payment:string|null;receipt:string|null;revision:number;state:string};
export type Ticket={id:string;previousId:string|null};
export type PublicOrder={id:string;state:string;receipt:string|null;quote:{totalMinor:number};returnBook:{rows:{id:string;amount:number;state:string;canCheck:boolean}[];remaining:{lineId:string;quantity:number}[];next:Ticket|null;review:boolean};delivery:{state:string}|null};
export type Hook={deliveryKey:string;eventKey:string;receiptId:string|null;destination:string;projectId:string;environment:string;envelope:unknown};
export type Install={provisionGuest(id:string):Promise<string>;approveReturn(input:RefundInput,order:Order):Promise<boolean>;config:Omit<PayConfig,"authorize"|"hooks"|"environment"|"deployment"|"allowedDestinations"|"appOrigin">};
export type Notice={delivery:string;event:string;kind:string;envelope_kind:string;payment:string|null;attempt:string|null;refund:string|null;review_case:string|null;receipt:string|null;invocations:number};
export class MerchantApproval {
  constructor(file:string);
  readonly file:string;
  matches(input:RefundInput,order:Order):boolean;
  get(command:string):RefundInput|undefined;
  count(kind:string):number;
  notices():Notice[];
}
export function openShop(dir:string,install:Install,approvals:MerchantApproval,localFetch:typeof fetch):Promise<{
  origin:string;call(path:string,opts?:RequestInit):Promise<Response>;
  post(cookie:string,body:object,code?:number):Promise<{order:PublicOrder;url:string;pending:boolean;engineStatus:string;awaitingApproval?:boolean}>;
  guest():Promise<string>;state(cookie:string):Promise<{orders:PublicOrder[];features:string[];access:string;enabled:boolean}>;
  begin(cookie:string,basket:{sku:string;quantity:number}[],lost?:boolean):Promise<PublicOrder>;
  shortLived(cookie:string,lost?:boolean):Promise<{order:PublicOrder;expires:number}>;
  currentOrder(id:string):Promise<{order:Order;rt:{pay:Pay|null;store:{scope:unknown;returns(id:string):{id:string;refund_id:string|null;amount:number}[]}}}>;
  authorizeReturn(orderId:string,id:string,previousId:string|null,items:{lineId:string;quantity:number}[],shippingMinor:number):Promise<RefundInput>;
  hook(delivery:Hook,signal:AbortSignal):Promise<void>;
  restart():Promise<void>;close():Promise<void>;storeDir:string;loseNextHook():void;
  runtime():Promise<{pay:Pay|null}>;
}>;
