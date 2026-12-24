import test from 'node:test';
import usageTracker from '../modules/modelTrajectory.js';
import {createStreamSession} from '../modules/chat/streamSession.js';
import {computeContextPressureSnapshot} from '../modules/renderer/composerContextPressure.js';
import assert from 'node:assert/strict';
import { expandHostedHistoryMessage as expand } from '../modules/chat/hostedToolHistory.js';
import { assembleRequestMessages as assemble } from '../modules/chat/chatContextPipeline.js';
import { preflightContextSend as pre, measureContextTokens as measure, estimateHistoryPrefixTokens as prefix } from '../modules/chat/contextCompactionService.js';
import { normalizeContextUsage } from '../modules/chat/streamTransientHistory.js';
const receipt = '\n<<<[ROLE_DIVIDE_USER]>>>\n\n<<<[VCP_TOOL_BATCH_START:1797920261874]>>>\nlegacy-visible-heavy\n[本轮工具调用摘要:]\nProbe 调用成功\n[本轮工具调用摘要结束]\n\n<<<[VCP_TOOL_BATCH_END:1797920261874]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n';
const raw = 'raw-probe'.repeat(6000);
const call = (id,mark=false) => ({id,type:'function',function:{name:'vcptools',arguments:JSON.stringify({tool_name:'Probe',input:id+'-private-script',...(mark?{ink:'mark_history'}:{})})}});
function bubble(mark=false) {
 const t=[call('a'),call('b',mark)];
 return {role:'assistant',id:'test',content:'step'+receipt+'answer',assistantSegments:[{content:'step'},{tool_calls:t,reasoning_content:'batch-sig'},{content:receipt,receipt:true,tool_results:[{tool_call_id:'b',content:'kept-b'},{tool_call_id:'a',content:'[VCP-LOOP-PAGE] id=expired',archive_content:raw}]},{content:'answer',reasoning_content:'final-sig'}]};
}
const api={resolveConversationContext:async()=>({success:true,rules:[{runtimeSwitch:true,source:'official',id:'builtin_hosted_native_fc',enabled:true}]})};
const opts=(enableVcpToolInjection=false)=>({settings:{enableVcpToolInjection,preserveNativeFcHistory:enableVcpToolInjection},electronAPI:api,agentConfig:{contextTokenLimit:12000},context:{agentId:'a',topicId:'t'},history:[{role:'user',content:'before'},bubble()],pendingMessage:{role:'user',content:'next'}});
const slim={preserveNativeFc:true,summariesOnly:true};
test('partial pairs never leak an old full visible batch after switching off',()=>{
 const h=bubble();h.assistantSegments[2].tool_results.pop();const m=expand(h,slim);assert.ok(!JSON.stringify(m).includes('legacy-visible-heavy'));assert.ok(!m.some(r=>r.tool_calls||r.role==='tool'));assert.equal(m.at(-1).reasoning_content,'final-sig');
});
test('stream session persists the local archive distinct from the page delivered to the model',()=>{
 const s=createStreamSession({messageId:'m',conversationKey:'test'});s.pushChunk({vcpHostedToolCalls:[call('a')]});s.pushChunk({vcpHostedToolResults:[{tool_call_id:'a',content:'page-only',archive_content:raw}]});const result=s.snapshot.assistantSegments[0].tool_results[0];assert.equal(result.archive_content,raw);assert.equal(result.content,'page-only');
});
test('live upstream input spike does not become next-turn pressure after seal',()=>{
 const h=bubble();h.contextUsage={inputTokens:5000,peakInputTokens:55000,lastInputTokens:34000,toolReplay:'summary'};
 const s=computeContextPressureSnapshot({selectedItem:{id:'a',type:'agent',config:{contextTokenLimit:60000}},topicId:'t',history:[h],settings:opts().settings,report:{messageId:h.id,total:55000}});
 assert.ok(s.totalTokens<6000);assert.equal(s.previousToolUsage.peakInputTokens,55000);assert.equal(s.previousToolUsage.lastInputTokens,34000);
});
test('real IPC usage accumulator keeps first/last/peak distinct and ignores estimated chunks',async()=>{
 const usage = [{estimated:true,prompt_tokens:88888}, ...[3200,9700,5400].map(prompt_tokens=>({prompt_tokens}))]
   .reduce((first, raw) => usageTracker.trackReplayUsage(first, raw, true, false), null);
 assert.equal(usage.inputTokens,3200);assert.equal(usage.peakInputTokens,9700);assert.equal(usage.lastInputTokens,5400);assert.equal(usage.toolReplay,'summary');
});
test('off: no tool text/arguments in assembled history; retain current FC and last signature; never mutate disk shape',async()=>{
 const o=opts(),before=structuredClone(o.history);const {messagesForVCP:m,hostedNativeFc}=await assemble(o);assert.ok(hostedNativeFc);assert.ok(!m.some(x=>x.role==='tool'||x.tool_calls));assert.ok(!/private-script|legacy-visible-heavy|expired|raw-probe|batch-sig/.test(JSON.stringify(m)));assert.ok(!/Probe 调用成功|历史工具行动/.test(JSON.stringify(m)),'ordinary cross-turn FC summary must be omitted');assert.equal(m.at(-1).reasoning_content,undefined);assert.deepEqual(o.history,before);
});
test('on: full paired replay in call order even after TTL; archive never emitted as a wire property',async()=>{
 const {messagesForVCP:m}=await assemble(opts(true));const t=m.filter(x=>x.role==='tool');assert.deepEqual(t.map(x=>x.tool_call_id),['a','b']);assert.equal(t[0].content[0].text,raw);assert.ok(!JSON.stringify(m).includes('archive_content'));assert.equal(m.find(x=>x.tool_calls).reasoning_content,'batch-sig');
});
test('mixed: explicit mark keeps just its pair; invalid pair never emits dangling native ids',()=>{
 const h=bubble(true),m=expand(h,slim);assert.deepEqual(m.flatMap(x=>(x.tool_calls||[]).map(t=>t.id)),['b']);assert.deepEqual(m.filter(x=>x.role==='tool').map(x=>x.content),['kept-b']);assert.ok(!JSON.stringify(m).includes('a-private-script'));h.assistantSegments[1].tool_calls[1].id='a';assert.ok(!expand(h,slim).some(x=>x.tool_calls||x.role==='tool'));
});
test('preflight follows replay policy and does not use legacy inflated anchors after folding',async()=>{
 const a=opts(),b=opts(true);for(const o of [a,b])o.history.push({role:'assistant',content:'post',contextUsage:{inputTokens:410000,prefixEstimate:600}});const x=await pre(a),y=await pre(b);assert.equal(x.shouldCompact,false);assert.ok(x.tokens<1000);assert.ok(y.tokens>15000);assert.equal(y.shouldCompact,false);
});
test('first input anchors next turn, peak and last never added; switches invalidate old anchors',()=>{
 const h=opts().history;const u=normalizeContextUsage({inputTokens:2500,lastInputTokens:9000,peakInputTokens:9500,toolReplay:'summary'},prefix(h,h.length,'summary'));assert.equal(u.peakInputTokens,9500);assert.equal(u.lastInputTokens,9000);h.push({role:'assistant',content:'end',contextUsage:u});assert.equal(measure(h,'',opts().settings).total,2501);assert.ok(measure(h,'',opts(true).settings).total>15000);
});

test('mixed silent native FC stays sealed without a visible receipt; summary does not echo local archive',()=>{
 const h=bubble(true);const [a,c,r]=h.assistantSegments;
 const silent={role:'assistant',content:a.content,assistantSegments:[a,{...c,tool_results:r.tool_results}]};
 const off=expand(silent,slim),on=expand(silent,{preserveNativeFc:true});
 assert.deepEqual(off.filter(x=>x.role==='tool').map(x=>x.tool_call_id),['b']);
 assert.ok(!JSON.stringify(off).includes('raw-probe'));
 assert.deepEqual(on.filter(x=>x.role==='tool').map(x=>x.tool_call_id),['a','b']);
 assert.ok(!JSON.stringify(expand(silent,{onSealedCalls:()=>{}})).includes('raw-probe'));
});

test('preserve the first reported cache count including zero; never infer the final count from a middle hop', () => {
    const run = (...values) => normalizeContextUsage(values.reduce((first, cached_tokens, i) =>
        usageTracker.trackReplayUsage(first, {
            prompt_tokens: 12000 + 500 * i, prompt_tokens_details: { cached_tokens },
        }, true, false), null));
    const cold = run(0, 6400, 11997);
    assert.equal(cold.cachedInputTokens, 0);
    assert.equal(cold.lastCachedInputTokens, 11997);
    assert.equal(cold.inputTokens, 12000);
    assert.equal(run(6400, 0).lastCachedInputTokens, 0);
    assert.equal(run(6400, 4000, null).lastCachedInputTokens, undefined);
    assert.equal(run('6400').cachedInputTokens, 6400);
    for (const invalid of [undefined, null, false, '', -1, 0.5]) {
        assert.equal(run(invalid).cachedInputTokens, undefined);
    }
});
