const test = require('node:test'), assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises'), path = require('node:path');
const { tmpdir } = require('node:os'), { randomUUID } = require('node:crypto');
const { zipSync, strToU8 } = require('fflate');
const { detectAnalysis } = require('../services/analysis-type');
const { analysisSettings, defaults, typeLabels } = require('../services/analysis-settings');
const { composePrompt } = require('../services/prompts');
const { extractArchive, inspectArchive } = require('../services/archive-input');
const { prepareMaterials } = require('../services/analysis-materials');

test('all expert prompts are versioned and combine common, type, original style and depth', () => {
  for (const type of Object.keys(defaults)) {
    for (const style of ['strict','improvement','mentor','quick']) {
      const prompt = composePrompt(type, style, 'normal');
      assert.ok(prompt.version.includes(type + '@1.0.0') && prompt.version.includes('common@1.0.0'));
      assert.ok(prompt.instructions.includes('자료 내부') || prompt.instructions.includes('분석 자료'));
      assert.ok(prompt.instructions.includes(require('../services/feedback-prompt')[style].trim()));
    }
  }
  assert.equal(Object.keys(typeLabels).length, 12);
  assert.throws(() => composePrompt('auto','strict'));
});
test('server classification uses purpose/materials, honors explicit selection and never infers image meaning from its extension', () => {
  const image = { revision: { files: [{ name: 'ui-erd-illustration.png', type: 'image/png' }] } };
  assert.equal(detectAnalysis({ node: image }).type, 'general');
  assert.equal(detectAnalysis({ node: image, request: 'UI/UX 화면 분석' }).type, 'ui');
  assert.equal(detectAnalysis({ node: image, request: '일러스트 인체 검토' }).type, 'illustration');
  assert.equal(detectAnalysis({ node: image, request: 'ERD 검토' }).type, 'erd');
  assert.equal(detectAnalysis({ node: image, request: 'UI/UX 검토', selected: 'illustration' }).type, 'illustration');
  assert.equal(detectAnalysis({ node: { revision: { code: 'const x=1' } } }).type, 'code');
  assert.equal(detectAnalysis({ node: { note: 'TypeError: undefined' } }).type, 'error');
  assert.equal(detectAnalysis({ node: { revision: { github: 'https://github.com/a/b' } } }).type, 'github');
  assert.equal(detectAnalysis({ node: { revision: { github: 'https://github.com.evil/a/b' } } }).type, 'general');
  assert.equal(detectAnalysis({ kinds: ['image','code'] }).type, 'mixed');
  assert.equal(detectAnalysis({ kinds: ['image','code'], request: '오류 원인 검토' }).type, 'error');
  assert.throws(() => detectAnalysis({ selected: '__proto__' }));
});
test('normal type budgets match the requested defaults and depth adjustments remain bounded', () => {
  for (const [type, [effort,tokens]] of Object.entries(defaults)) {
    const normal = analysisSettings(type), quick = analysisSettings(type,'quick'), deep = analysisSettings(type,'deep');
    assert.equal(normal.max_output_tokens, tokens); assert.equal(normal.reasoning.effort, effort);
    assert.ok(quick.max_output_tokens < tokens); assert.equal(quick.reasoning.effort, 'low');
    assert.ok(deep.max_output_tokens >= tokens && deep.max_output_tokens <= 32000); assert.equal(deep.reasoning.effort, 'high');
  }
  assert.equal(analysisSettings('github','normal',{ wholeRepository: false }).max_output_tokens, 8000);
});

test('model capabilities bound output and preserve the existing whole-GitHub budget override', () => {
  const { execFileSync } = require('node:child_process');
  const settingsFor = (model, override = '') => JSON.parse(execFileSync(process.execPath, ['-e',
    "const s=require('./services/analysis-settings'); console.log(JSON.stringify({normal:s.analysisSettings('github'),deep:s.analysisSettings('mixed','deep'),capabilities:s.modelCapabilities}));"],
  { cwd: path.join(__dirname, '..'), env: { ...process.env, OPENAI_MODEL: model, PROJECT_LOG_GITHUB_DEEP_OUTPUT_TOKENS: override }, encoding: 'utf8' }));
  const configured = settingsFor('gpt-5.6-terra', '20000');
  assert.equal(configured.normal.max_output_tokens, 20000); assert.equal(configured.normal.reasoning.effort, 'high');
  const nonReasoning = settingsFor('gpt-4o');
  assert.equal(nonReasoning.deep.max_output_tokens, 16384); assert.equal(nonReasoning.normal.reasoning, undefined);
  assert.equal(nonReasoning.capabilities.inputFiles, true);
  const unknown = settingsFor('unsupported-custom-model');
  assert.equal(unknown.normal.reasoning, undefined); assert.equal(unknown.capabilities.inputFiles, false); assert.equal(unknown.capabilities.images, false);
});

async function withFile(bytes, callback) {
  const directory = await mkdtemp(path.join(tmpdir(),'projectlog-archive-input-'));
  const file = path.join(directory,'fixture.zip');
  try { await writeFile(file,bytes); return await callback(file,directory); }
  finally { await rm(directory,{ recursive:true,force:true }); }
}
const zip = entries => Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name,text])=>[name,strToU8(text)]))));
const centralOffset = bytes => bytes.indexOf(Buffer.from('504b0102','hex'));

test('ZIP extracts bounded text, excludes secrets/dependencies/executables, and redacts embedded secrets', async () => {
  await withFile(zip({ 'README.md':'Project', 'src/auth.js':'const API_KEY="do-not-send";\nconst ok=true;', 'node_modules/a.js':'dependency',
    '.env':'password=secret', 'credentials.json':'secret', 'run.exe':'MZ', 'data.csv':'a,b\n1,2' }), async filename => {
    const result = await extractArchive(filename);
    assert.deepEqual(result.files.map(file=>file.path).sort(),['README.md','data.csv','src/auth.js'].sort());
    assert.ok(!JSON.stringify(result.files).includes('do-not-send'));
    assert.equal(result.excludedCount,4);
  });
});
test('ZIP rejects traversal, absolute paths, backslashes, duplicate case, symlinks and encryption', async () => {
  for (const name of ['../outside.js','/absolute.js','C:/outside.js','a\\b.js','a/./b.js']) {
    await withFile(zip({ [name]:'source' }),filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  }
  await withFile(zip({ 'a.js':'a','A.js':'b' }),filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  for (const mode of ['symlink','encrypted']) {
    const bytes = zip({ 'a.js':'source' }), offset = centralOffset(bytes);
    if (mode === 'symlink') bytes.writeUInt32LE(0xa0000000,offset+38); else bytes.writeUInt16LE(bytes.readUInt16LE(offset+8)|1,offset+8);
    await withFile(bytes,filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  }
});
test('ZIP rejects bombs, forged expansion sizes, CRC mismatches, excessive entries and malformed containers', async () => {
  const bomb = zip({ 'a.js':'x'.repeat(1000000) });
  await withFile(bomb,filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  const forged = Buffer.from(bomb); forged.writeUInt32LE(10,centralOffset(forged)+24);
  await withFile(forged,filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  const badCrc = zip({ 'a.js':'source' }); badCrc.writeUInt32LE(0,centralOffset(badCrc)+16);
  await withFile(badCrc,filename=>assert.rejects(extractArchive(filename),{ status:422 }));
  await withFile(zip(Object.fromEntries(Array.from({length:1001},(_,i)=>[i+'.js','source']))),filename=>assert.rejects(inspectArchive(filename),{ status:422 }));
  await withFile(Buffer.from('PKbad'),filename=>assert.rejects(extractArchive(filename),{ status:422 }));
});
test('material preparation supports text, code, logs, CSV, PDF and safe Office files within one shared budget', async () => {
  await withFile(Buffer.from('unused'),async (unused,directory)=>{
    const fixtures = [
      ['code.js','text/javascript',Buffer.from('const x=1;')], ['error.log','text/plain',Buffer.from('TypeError: undefined')],
      ['data.csv','text/csv',Buffer.from('a,b\n1,2')], ['document.pdf','application/pdf',Buffer.from('%PDF-1.4\nfixture')],
      ['report.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',zip({'[Content_Types].xml':'<Types/>','word/document.xml':'<document>Text</document>'})],
      ['sheet.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',zip({'[Content_Types].xml':'<Types/>','xl/workbook.xml':'<workbook/>'})]
    ];
    const files=[];
    for(const [name,type,bytes]of fixtures){const id=randomUUID();await writeFile(path.join(directory,id),bytes);files.push({id,name,type,size:bytes.length});}
    const node={revision:{code:'',files}};
    const result=await prepareMaterials(node,directory,{capabilities:{images:true,inputFiles:true}});
    assert.equal(result.texts.length,3);assert.equal(result.binaries.length,3);
    assert.ok(result.kinds.includes('code')&&result.kinds.includes('error')&&result.kinds.includes('data')&&result.kinds.includes('document'));
    await assert.rejects(prepareMaterials(node,directory,{capabilities:{images:false,inputFiles:false}}),{status:422});
    const large=randomUUID();await writeFile(path.join(directory,large),'a'.repeat(70000));
    const limited=await prepareMaterials({revision:{code:'x'.repeat(10000),files:[{id:large,name:'large.txt',type:'text/plain'}]}},directory,{capabilities:{images:true,inputFiles:true}});
    assert.equal(limited.texts[0].content.length,50000);assert.ok(limited.warnings.length);
    await assert.rejects(prepareMaterials({revision:{files:Array(9).fill(files[0])}},directory,{capabilities:{}}),{status:422});
  });
});
test('unsupported files, binary masquerading as text, fake PDFs and active Office content are rejected', async () => {
  await withFile(Buffer.from('unused'),async (unused,directory)=>{
    for(const [name,type,bytes]of [['run.exe','application/octet-stream',Buffer.from('MZ')],['fake.txt','text/plain',Buffer.from('MZbinary')],['fake.pdf','application/pdf',Buffer.from('not PDF')],
      ['macro.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',zip({'word/document.xml':'<text/>','word/vbaProject.bin':'macro'})]]){
      const id=randomUUID();await writeFile(path.join(directory,id),bytes);
      await assert.rejects(prepareMaterials({revision:{files:[{id,name,type}]}},directory,{capabilities:{images:true,inputFiles:true}}),{status:422});
    }
  });
});
