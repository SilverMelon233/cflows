import { test } from "node:test";
import { parseFlow, checkFlow, lowerFlow } from "../../dsl/test/_helpers.ts";
import { verifyStoredFlowForPublish } from "../src/verify.ts";
import { templateFieldRefs, templateLocalNames } from "../../dsl/src/template-refs.ts";
import { evalValue } from "../../dsl/src/eval.ts";
const opts=(C:any)=>({contract:C,templateRefs:(t:string)=>({fields:templateFieldRefs(t),locals:templateLocalNames(t)}),compileExpr:(ast:any)=>(read:(f:string)=>unknown)=>evalValue(ast,{},read)});
async function run(C:any,src:string,label:string){
  const p=parseFlow(src); if(!p.file){console.log(label,"PARSE_ERR");return;}
  const c=checkFlow(p.file,C,"input"); if((c.errors as any[]).length){console.log(label,"CHECK",(c.errors as any[]).map(e=>e.message).slice(0,2));return;}
  const l=lowerFlow(p.file,{name:"t",checked:c});
  const v=await verifyStoredFlowForPublish(l.flow!,opts(C) as any);
  console.log(label, v.isErr()?("FAIL "+JSON.stringify(v.error).slice(0,120)):"PROVED");
}
test("x", async()=>{
  await run({input:{kind:"object",fields:{tags:{kind:"array",items:{kind:"str"},nullish:true}}},output:{ok:{kind:"bool"}}},
    'if input.tags == null: output.ok = true;\nif input.tags != null: output.ok = false;\n', "array? ==null 二分支");
  // 反例：验证假证明 —— bool? 里 x==null 与 x==true 是否被错误判互斥（它们其实可同真? 不,真null时==true假；但x==null恒false说明模型错）
  await run({input:{kind:"object",fields:{b:{kind:"bool",nullish:true}}},output:{ok:{kind:"bool"}}},
    'if input.b == null: output.ok = true;\n', "单个 bool?==null (看被编成什么)");
});
