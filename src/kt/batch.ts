import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { KtClient, KtError, baseUnitOf, parseCzechNumber, assertCzechDate, todayCzech, slovakUnitLabel, type MealId } from './client.js';

export type BatchItem = {kind:'food';foodId:string;amount:number;unitId?:string}|{kind:'recipe';mealId:string;fraction:number};
type Row=Record<string,unknown>;
type Prepared={item:BatchItem;id:string;unit:string;energy:number;amount:number;title:string};
type Result={status:'logged'|'duplicate'|'rolled_back'|'uncertain';entryIds:string[];note?:string;energy?:number};
type RecordState={hash:string;result:Result};
function slotRows(d:Row,meal:MealId):Row[]{
  const slot=(d.times as Row[]).find(s=>s.id===meal);
  if(!slot||!Array.isArray(slot.foodstuff))throw new KtError('Diary slot unavailable');
  return slot.foodstuff as Row[];
}
function sameAmount(row:Row,p:Prepared):boolean{
  const unit=String(row.unit??'');
  if(p.item.kind==='recipe'){
    const m=unit.match(/^([\d.,]+)\s*%$/);
    return !!m&&Math.abs((parseCzechNumber(m[1])??-100)-p.amount*100)<0.011;
  }
  const m=unit.match(/^([\d.,]+)\s*[x×]\s*(.+)$/);
  const amount=m?parseCzechNumber(m[1]):1;
  const label=m?m[2]:unit;
  // Same ID and quantity in the same actual unit; compare labels after
  // conservative normalization (not energy alone).
  const norm=(s:string)=>slovakUnitLabel(s.toLowerCase()).replace(/\s+/g,'').replace(/,/g,'.');
  return amount!==null&&Math.abs(amount-p.amount)<0.000001&&norm(label??'')===norm(p.unit);
}
function identity(row:Row,p:Prepared){return row.guidType===p.id|| (p.item.kind==='recipe'&&row.guidUserMeal===p.id);}
function matches(row:Row,p:Prepared){return identity(row,p)&&sameAmount(row,p);}
function verified(row:Row,p:Prepared){const e=parseCzechNumber(row.energy);return matches(row,p)&&e!==null&&Math.abs(e-p.energy)<=Math.max(2,p.energy*0.01);}

/** One coordinator per account/process. Persistent journal is written before
 * any remote mutation. A crash leaves an uncertain record, never auto-retries.
 * External browser writes cannot be locked: ambiguous new rows are not deleted. */
export class DiaryBatch {
  private queue:Promise<unknown>=Promise.resolve();
  private records:Record<string,RecordState>=Object.create(null);
  constructor(private kt:KtClient,private path?:string){
    if(path&&existsSync(path)){
      const data=JSON.parse(readFileSync(path,'utf8'));
      if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('Invalid batch journal');
      this.records=Object.assign(Object.create(null),data);
    }
  }
  private save(key:string,value:RecordState){
    const next:Record<string,RecordState>=Object.assign(Object.create(null),this.records);
    next[key]=value;
    if(this.path){
      mkdirSync(dirname(this.path),{recursive:true});
      const tmp=this.path+'.tmp';
      writeFileSync(tmp,JSON.stringify(next),{mode:0o600});
      renameSync(tmp,this.path);
    }
    this.records=next;
  }
  /** All MCP diary writes using this coordinator are serialized. */
  run(args:{items:BatchItem[];meal:MealId;date?:string;requestId?:string;allowDuplicate?:boolean;preview?:boolean}):Promise<Result|{status:'preview';items:Prepared[];energy:number;duplicates:string[]}>{
    const task=this.queue.then(()=>this.execute(args));
    this.queue=task.catch(()=>{});
    return task;
  }
  private async execute(args:{items:BatchItem[];meal:MealId;date?:string;requestId?:string;allowDuplicate?:boolean;preview?:boolean}){
    const date=assertCzechDate(args.date??todayCzech());
    if(!['1','2','3','4','5','6'].includes(args.meal)||!args.items.length||args.items.length>30)throw new KtError('Invalid meal or batch size');
    if(args.requestId!==undefined&&!/^[a-zA-Z0-9._:-]{1,128}$/.test(args.requestId))throw new KtError('Invalid request ID');
    const hash=createHash('sha256').update(JSON.stringify({date,meal:args.meal,items:args.items,allowDuplicate:!!args.allowDuplicate})).digest('hex');
    const key=args.requestId?'id:'+args.requestId:'auto:'+hash;
    const previous=this.records[key];
    if(!args.preview&&previous){
      if(previous.hash!==hash)throw new KtError('Request ID reused with different content');
      // Explicit keys are durable; implicit keys protect uncertain outcomes and\n      // completed writes only while the matching diary entries remain.\n      if(args.requestId||previous.result.status==='uncertain')return previous.result;\n      if(previous.result.status==='logged'){\n        const existing=slotRows(await this.kt.getDiary(date),args.meal);\n        if(previous.result.entryIds.every(id=>existing.some(r=>r.id===id)))return previous.result;\n      }
    }
    if(!args.preview&&args.allowDuplicate&&!args.requestId)throw new KtError('Intentional duplicate requires a new request ID');
    const prepared:Prepared[]=[];
    for(const item of args.items){
      if(item.kind==='food'){
        if(!Number.isFinite(item.amount)||item.amount<=0)throw new KtError('Invalid food amount');
        const d=await this.kt.getFoodDetail(item.foodId);
        const unit=d.units.find(u=>u.id===(item.unitId??baseUnitOf(d.units)));
        if(!unit)throw new KtError('Invalid food unit');
        const n=await this.kt.getNutrition(item.foodId,item.amount,unit.id);
        if(n.energy===null||n.energy<0||n.energyUnit!=='kcal')throw new KtError('Invalid food energy');
        prepared.push({item:{...item,unitId:unit.id},id:item.foodId,unit:unit.title,amount:item.amount,energy:n.energy,title:d.title});
      }else{
        if(!Number.isFinite(item.fraction)||item.fraction<=0||item.fraction>1)throw new KtError('Invalid recipe fraction');
        const d=await this.kt.getMealDetail(item.mealId);
        if(d.nutrition.energy===null||d.nutrition.energy<0||d.nutrition.energyUnit!=='kcal')throw new KtError('Invalid recipe energy');
        prepared.push({item,id:item.mealId,unit:'%',amount:item.fraction,energy:d.nutrition.energy*item.fraction,title:d.title});
      }
    }
    const before=slotRows(await this.kt.getDiary(date),args.meal);
    const duplicates=prepared.filter(p=>before.some(r=>matches(r,p))).map(p=>p.title);
    const keys=prepared.map(p=>JSON.stringify([p.item.kind,p.id,p.unit,p.amount]));
    if(new Set(keys).size!==keys.length)throw new KtError('Repeated identical items in batch: combine quantities first');
    const energy=prepared.reduce((s,p)=>s+p.energy,0);
    if(args.preview)return {status:'preview' as const,items:prepared,energy,duplicates};
    if(duplicates.length&&!args.allowDuplicate)return {status:'duplicate' as const,entryIds:[],note:'Existing matching entries: '+duplicates.join(', ')+'. Confirm intentional repeat with a new request ID.'};
    const ids:string[]=[];
    const pending:Result={status:'uncertain',entryIds:[],note:'Request started; inspect diary before retrying.'};
    this.save(key,{hash,result:pending});
    let uncertain=false;
    try{
      for(const p of prepared){
        const prior=new Set(slotRows(await this.kt.getDiary(date),args.meal).map(r=>r.id));
        try{
          if(p.item.kind==='food')await this.kt.logFood({...p.item,meal:args.meal,date});
          else {
            const result=await this.kt.mealFraction({...p.item,meal:args.meal,date});
            if(result.status!=='logged')throw new KtError('Recipe write not verified');
          }
        }catch{uncertain=true;throw new KtError('Write outcome uncertain');}
        uncertain=true;
        const added=slotRows(await this.kt.getDiary(date),args.meal).filter(r=>!prior.has(r.id));
        const row=added.length===1?added[0]:undefined;
        if(!row||typeof row.id!=='string'||!verified(row,p))throw new KtError('Unable to verify exactly one new entry');
        ids.push(row.id);
        uncertain=false;
        this.save(key,{hash,result:{...pending,entryIds:[...ids]}});
      }
      const result:Result={status:'logged',entryIds:ids,energy};
      this.save(key,{hash,result});
      return result;
    }catch{
      const remaining=[...ids];
      for(const id of [...ids].reverse()){
        try{
          await this.kt.deleteDiaryEntry(date,id);
          if(slotRows(await this.kt.getDiary(date),args.meal).some(r=>r.id===id))throw new KtError('Rollback not verified');
          remaining.splice(remaining.indexOf(id),1);
        }catch{uncertain=true;}
      }
      const result:Result={status:uncertain?'uncertain':'rolled_back',entryIds:remaining,note:uncertain?'A write or rollback could not be verified. Inspect diary; do not retry automatically.':'Verified earlier entries removed; no automatic retry.'};
      this.save(key,{hash,result});
      return result;
    }
  }
}
