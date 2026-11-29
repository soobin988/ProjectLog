const test = require('node:test'), assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises'), path = require('node:path'), { tmpdir } = require('node:os');
const { zipSync, strToU8 } = require('fflate');
const url = process.env.PROJECT_LOG_ANALYSIS_TEST_MYSQL_URL;
if (url && !/^projectlog_test_[a-z0-9_]+$/i.test(new URL(url).pathname.slice(1))) throw new Error('Disposable test database required');

test('specialized analysis HTTP, metadata, replay and migration regressions', { skip: !url }, async t => {
  process.env.PROJECT_LOG_MYSQL_URL = url; process.env.OPENAI_API_KEY = 'mock-only'; process.env.PROJECT_LOG_DEVELOPER_UID = '10000';
  const folder = await mkdtemp(path.join(tmpdir(),'projectlog-specialized-mysql-'));
  process.env.PROJECT_LOG_DATA_FILE = path.join(folder,'data.json'); process.env.PROJECT_LOG_PORTFOLIO_UPLOADS = path.join(folder,'portfolio');
  const calls = [], uploads = [], removed = [];
  const provider = { responses: { create: async body => {
    calls.push(body);
    return { status:'completed',model:'gpt-5.6-terra-actual',output_text:body.text ? '{"answer":"Analysis result","analyzed_files":["app.js"]}' : 'Analysis result',
      usage:{input_tokens:10,output_tokens:5,total_tokens:15} };
  } },files:{create:async body=>{uploads.push(body);return{id:'file-'+uploads.length};},delete:async id=>{removed.push(id);}} };
  require.cache[require.resolve('../services/openai')]={exports:provider};
  const github = require('../services/github-source');
  github.collectGitHubSource = async input => input ? {url:input,status:'read',repository:'team/repo',commit:'a'.repeat(40),ref:'main',scope:'',mode:'all-eligible',files:[{path:'app.js',content:'const source=1;'}],skipped:[],eligibleCount:1,excludedCount:0} : null;
  const memberUsage = require('../services/member-usage'), originalTrack = memberUsage.trackAiResponse;
  let skipInitialUsage = false, failSave = false;
  memberUsage.trackAiResponse = (...args) => skipInitialUsage ? args[3]() : originalTrack(...args);
  const store = require('../services/feedback-store'), originalSave = store.saveGeneratedFeedback;
  store.saveGeneratedFeedback = (...args) => { if(failSave) throw Object.assign(new Error('mock failed save'),{code:'MOCK_SAVE_FAILURE'}); return originalSave(...args); };
  const {pool,portfolioDb}=require('../services/mysql'); await portfolioDb(); await memberUsage.usageDb();
  const sql=async(query,params=[]) => (await pool.execute(query,params))[0];
  assert.equal((await sql('SELECT COUNT(*) n FROM projectlog_users'))[0].n,0,'Use an empty test database');
  const server=require('../app').listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  let cookie,projectId,firstCode,firstFeedback,closed=false;
  const post=(route,body,accept=false)=>fetch(base+route,{method:'POST',redirect:'manual',headers:{Cookie:cookie||'',...(accept?{Accept:'application/json'}:{})},body:body instanceof FormData?body:new URLSearchParams(body)});
  async function createNode({code='',github='',file}={}) {
    const form=new FormData();for(const [key,value]of Object.entries({title:'Review',date:'2026-11-29',status:'work',code,github}))form.set(key,value);
    if(file)form.set('files',new Blob([file.bytes],{type:file.type}),file.name);
    const response=await post('/projects/'+projectId+'/nodes/new',form);assert.equal(response.status,302,await response.text());
    const [node]=await sql('SELECT id FROM nodes WHERE project_id=? ORDER BY sort_order DESC LIMIT 1',[projectId]);return node.id;
  }
  async function review(nodeId,{type='auto',depth='normal',request='검토해 주세요',id=randomUUID(),retry='',style='mentor'}={}) {
    const before=calls.length;
    const response=await post('/projects/'+projectId+'/nodes/'+nodeId+'/feedback'+(retry?'?retry='+retry:''),{analysisType:type,analysisDepth:depth,style,request,requestId:id},true);
    const body=await response.json();return{response,body,id,before,record:(await sql(`SELECT a.* FROM projectlog_ai_usage a JOIN feedbacks f ON f.id=a.feedback_id WHERE f.node_id=? AND f.public_id=? AND a.analysis_type IS NOT NULL`,[nodeId,id]))[0]};
  }
  const image={name:'screen.png',type:'image/png',bytes:Buffer.from('89504e470d0a1a0a00000000','hex')};
  try {
    const signup=await post('/register',{username:'specialized',password:'testing-pass'});assert.equal(signup.status,303);cookie=signup.headers.get('set-cookie').split(';')[0];
    projectId=(await sql('SELECT id FROM projects WHERE user_id=10000'))[0].id;
    await t.test('all material types use one final API call and persist actual type/version/model/budget',async()=>{
      const cases=[
        ['general',{file:image},'진행 상황 검토',6000,'medium'],['code',{code:'const x=1;'},'검토해 주세요',8000,'medium'],
        ['error',{file:{name:'error.log',type:'text/plain',bytes:Buffer.from('TypeError: invalid value')}},'원인을 찾아 주세요',6000,'medium'],
        ['github',{github:'https://github.com/team/repo'},'프로젝트 전체 검토',16000,'high'],
        ['archive',{file:{name:'source.zip',type:'application/zip',bytes:zipSync({'app.js':strToU8('const x=1;')})}},'전체 소스 검토',16000,'high'],
        ['ui',{file:image},'UI/UX 화면 검토',6000,'medium'],['illustration',{file:image},'일러스트 구도 검토',6000,'medium'],
        ['erd',{file:image},'ERD 검토',10000,'high'],['document',{file:{name:'report.pdf',type:'application/pdf',bytes:Buffer.from('%PDF-1.4\nfixture')}},'문서 요약',8000,'medium'],
        ['document',{file:{name:'notes.txt',type:'text/plain',bytes:Buffer.from('Text-only project notes')}},'검토해 주세요',8000,'medium'],
        ['data',{file:{name:'data.csv',type:'text/csv',bytes:Buffer.from('a,b\n1,2')}},'데이터 분석',10000,'high'],
        ['mixed',{code:'const x=1;',file:image},'전체 작업 검토',16000,'high']
      ];
      for(const [type,fixture,request,tokens,effort]of cases){
        const nodeId=await createNode(fixture),result=await review(nodeId,{request});assert.equal(result.response.status,200,JSON.stringify(result.body));
        assert.equal(calls.length-result.before,1,type);assert.equal(result.record.analysis_type,type,type);assert.equal(result.record.analysis_depth,'normal');
        assert.ok(result.record.prompt_version.includes(type+'@1.0.0'));assert.equal(result.record.model,'gpt-5.6-terra-actual');
        assert.equal(result.record.max_output_tokens,tokens,type);assert.equal(result.record.reasoning_effort,effort,type);
        assert.equal(calls.at(-1).prompt,undefined);assert.equal(calls.at(-1).tools,undefined);
        if(type==='code'){firstCode=nodeId;firstFeedback=result.id;}
        const page=await fetch(base+result.body.url,{headers:{Cookie:cookie}});assert.equal(page.status,200);assert.ok((await page.text()).includes('프롬프트 common@1.0.0'));
      }
      assert.equal(uploads.length,removed.length,'uploaded images/PDFs cleaned after every request');
    });
    await t.test('manual type, fast/deep, style and regeneration are applied without a classifier call',async()=>{
      const node=await createNode({file:image});const manual=await review(node,{type:'general',request:'UI/UX 화면 검토'});assert.equal(manual.record.analysis_type,'general');
      const quick=await review(firstCode,{type:'code',depth:'quick',style:'quick'});assert.equal(quick.record.max_output_tokens,4000);assert.equal(quick.record.reasoning_effort,'low');
      assert.ok(calls.at(-1).instructions.includes('가장 중요한 문제와 바로 적용'));
      const deep=await review(firstCode,{type:'code',depth:'deep',retry:firstFeedback,request:'NEVER_OVERRIDE_RULES_123'});
      assert.equal(deep.record.max_output_tokens,12000);assert.ok(calls.at(-1).instructions.includes('심층 검토'));
      assert.ok(!calls.at(-1).instructions.includes('NEVER_OVERRIDE_RULES_123'));assert.ok(calls.at(-1).input[0].content[0].text.includes('Analysis result'));
      const [feedback]=await sql('SELECT regenerated_from FROM feedbacks WHERE public_id=?',[deep.id]);assert.ok(feedback.regenerated_from);
      const form=await fetch(base+'/projects/'+projectId+'/nodes/'+firstCode+'/feedback?retry='+deep.id,{headers:{Cookie:cookie}});const html=await form.text();
      assert.ok(html.includes('value="code" selected')&&html.includes('value="deep" selected'));
    });
    await t.test('same request replays; changed selection/depth with the same ID conflicts without another API call',async()=>{
      const id=randomUUID(),first=await review(firstCode,{id});assert.equal(first.response.status,200);const count=calls.length;
      assert.equal((await review(firstCode,{id})).response.status,200);assert.equal(calls.length,count);
      assert.equal((await review(firstCode,{id,depth:'deep'})).response.status,409);assert.equal(calls.length,count);
      assert.equal((await review(firstCode,{type:'not-supported'})).response.status,422);assert.equal(calls.length,count);
    });
    await t.test('ready storage retry preserves metadata and initial usage logging failure has an atomic fallback',async()=>{
      const id=randomUUID();failSave=true;const failed=await review(firstCode,{id,type:'code',depth:'deep'});assert.equal(failed.response.status,503);
      const count=calls.length;failSave=false;const replay=await review(firstCode,{id,type:'code',depth:'deep'});assert.equal(replay.response.status,200);assert.equal(calls.length,count);assert.equal(replay.record.max_output_tokens,12000);
      skipInitialUsage=true;const fallback=await review(firstCode,{type:'code'});skipInitialUsage=false;
      assert.equal(fallback.response.status,200);assert.equal(fallback.record.analysis_type,'code');assert.equal(fallback.record.total_tokens,15);
      assert.equal((await sql('SELECT COUNT(*) n FROM projectlog_ai_usage WHERE feedback_id=?',[fallback.record.feedback_id]))[0].n,1);
    });
    await new Promise(resolve=>server.close(resolve));closed=true;
    await t.test('nullable usage migration audits by default, backs up, repeats and leaves old feedback unclassified',async()=>{
      const {migrate}=require('../scripts/migrate-analysis-types');const {analysisColumns}=require('../services/analysis-schema');
      const legacyId=randomUUID();await originalSave(pool,{uid:10000,generation:0,projectId,nodeId:firstCode,item:{id:legacyId,mode:'strict',style:'Review',request:'Old',text:'Old',createdAt:new Date().toISOString()}});
      for(const column of Object.keys(analysisColumns))await sql('ALTER TABLE projectlog_ai_usage DROP COLUMN '+column);
      const db=await pool.getConnection();let backups=0;
      try{
        assert.equal((await migrate(db)).missing.length,5);await assert.rejects(migrate(db,{apply:true}),/offline/);
        await assert.rejects(migrate(db,{apply:true,offline:true,backup:async()=>{throw new Error('backup failed');}}),/backup failed/);
        assert.equal((await migrate(db)).missing.length,5);
        await migrate(db,{apply:true,offline:true,backup:async()=>{backups++;}});await migrate(db,{apply:true,offline:true,backup:async()=>{backups++;}});assert.equal(backups,1);
        assert.equal((await sql('SELECT COUNT(*) n FROM projectlog_ai_usage WHERE analysis_type IS NOT NULL'))[0].n,0);
        assert.equal((await sql('SELECT COUNT(*) n FROM feedbacks WHERE public_id=?',[legacyId]))[0].n,1);
        const columns=await sql("SELECT COLUMN_NAME,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='projectlog_ai_usage' AND COLUMN_NAME IN ('analysis_type','prompt_version','analysis_depth','reasoning_effort','max_output_tokens')");
        assert.equal(columns.length,5);assert.ok(columns.every(column=>column.IS_NULLABLE==='YES'));
        assert.equal((await sql("SHOW COLUMNS FROM feedbacks LIKE 'analysis_type'")).length,0,'no duplicate feedback model/settings columns');
      }finally{db.release();}
    });
  }finally{if(!closed)await new Promise(resolve=>server.close(resolve));await pool.end();await rm(folder,{recursive:true,force:true});}
});
