import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiaryBatch, type BatchItem } from './batch.js';
import { KtClient, slovakFoodTitle, slovakUnitLabel } from './client.js';

function setup(t:TestContext) {
  const kt=new KtClient({email:'fake',password:'fake'});
  const rows:Record<string,unknown>[]=[];
  let seq=0;
  let writes=0;
  let fail=false;
  t.mock.method(kt,'getFoodDetail',async(id:string)=>({id,title:'Banán',units:[{id:'g',title:'1 g',grams:1}],defaultAmount:100,defaultUnitId:'g'}));
  t.mock.method(kt,'getNutrition',async()=>({energy:100,energyUnit:'kcal'}));
  t.mock.method(kt,'getDiary',async()=>({times:[{id:'1',foodstuff:structuredClone(rows)}]}));
  t.mock.method(kt,'logFood',async(a:{foodId:string;amount:number})=>{
    writes++;
    if(fail&&a.foodId==='b')throw Error('Network failed');
    rows.push({id:'entry'+(++seq),guidType:a.foodId,unit:a.amount+' x 1 g',energy:'100',type:'foodstuff'});
  });
  t.mock.method(kt,'deleteDiaryEntry',async(_date:string,id:string)=>{const i=rows.findIndex(r=>r.id===id);if(i>=0)rows.splice(i,1);});
  t.mock.method(kt,'getMealDetail',async()=>({title:'Recipe',nutrition:{energy:400,energyUnit:'kcal'}}));
  t.mock.method(kt,'mealFraction',async(a:{mealId:string;fraction:number})=>{
    writes++;const id='entry'+(++seq);
    rows.push({id,guidType:a.mealId,guidUserMeal:a.mealId,unit:String(a.fraction*100)+'%',energy:String(a.fraction*400),type:'foodstuff'});
    return {status:'logged',entryId:id};
  });
  return {kt,rows,writes:()=>writes,fail:()=>{fail=true;}};
}
const food=(id:string):BatchItem=>({kind:'food',foodId:id,amount:100});
const args={meal:'1' as const,date:'29.12.2026'};
test('batch preview does not write; invalid last unit prevents all writes',async t=>{
  const x=setup(t);const b=new DiaryBatch(x.kt);
  assert.equal((await b.run({...args,items:[food('a')],preview:true})).status,'preview');
  await assert.rejects(b.run({...args,items:[food('a'),{kind:'food',foodId:'b',amount:1,unitId:'bad'}]}));
  assert.equal(x.writes(),0);
});
test('mixed batch writes each item once and persists replay protection across restart',async t=>{
  const x=setup(t);const dir=mkdtempSync(join(tmpdir(),'kt-batch-'));
  try{
    const path=join(dir,'journal.json');
    const req={...args,requestId:'mixed',items:[food('a'),{kind:'recipe' as const,mealId:'r',fraction:0.25}]};
    const b=new DiaryBatch(x.kt,path);
    const [a,c]=await Promise.all([b.run(req),b.run(req)]);
    assert.equal(a.status,'logged');assert.deepEqual(a,c);assert.equal(x.writes(),2);
    assert.deepEqual(await new DiaryBatch(x.kt,path).run(req),a);
    await assert.rejects(b.run({...req,items:[food('b')]}));
    assert.equal(x.writes(),2);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('existing identical diary row blocks repeat unless explicitly authorized',async t=>{
  const x=setup(t);const b=new DiaryBatch(x.kt);
  x.rows.push({id:'existing',guidType:'a',unit:'100 x 1 g',energy:'100'});
  assert.equal((await b.run({...args,items:[food('a')],requestId:'blocked'})).status,'duplicate');
  assert.equal(x.writes(),0);
  assert.equal((await b.run({...args,items:[food('a')],requestId:'intentional',allowDuplicate:true})).status,'logged');
  assert.equal(x.rows.length,2);
});
test('failure rolls back only verified entries and blocks uncertain replay',async t=>{
  const x=setup(t);const b=new DiaryBatch(x.kt);
  x.rows.push({id:'unrelated',guidType:'other',unit:'100 x 1 g',energy:'100'});
  x.fail();
  const req={...args,requestId:'failure',items:[food('a'),food('b')]};
  const r=await b.run(req);
  assert.equal(r.status,'uncertain');
  assert.deepEqual(x.rows.map(r=>r.id),['unrelated']);
  assert.deepEqual(await b.run(req),r);
  assert.equal(x.writes(),2);
});
test('localized aliases do not change unknown brand names',()=>{
  assert.equal(slovakFoodTitle('vejce slepičí'),'slepačie vajce');
  assert.equal(slovakFoodTitle('Unknown Brand'),'Unknown Brand');
  assert.equal(slovakUnitLabel('2 x balení (50 g)'),'2 x balenie (50 g)');
});
