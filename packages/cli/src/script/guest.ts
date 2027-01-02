// The guest's whole API (`docs/pica.d.ts`): `generate`, `file` and `job`.
// Bytes never enter it: a file is its hash or its address. Every rule is
// kept by the host (`host.ts` / `plan-host.ts`); this only gives values their
// methods and, in `plan` mode, hydrates placeholder results with read traps.

/**
 * Names a script cannot reuse. `file` and `job` are not among them: `const job =
 * await generate(…)` is what anyone writes, and it only hides the function there.
 */
export const RESERVED = ['generate'] as const

/** The custom projection: a File shows its path, a Job its id and result. */
export const VIEW = '__picaView'

const PLAN_EXTRA = String.raw`
const __placeholders=new WeakMap()
const __planJobs=new WeakMap()
const __unknownArrays=new WeakMap()
const __trap=(step,model,jobId,field)=>{__sync('stop',step,model,jobId,field,typeof __statement==='number'?__statement:-1)}
const __fileFields=['path','contentType','size','width','height','durationSeconds','fps','url','file_name','file_size','content_type']
const __arrayMethods=['map','forEach','filter','slice','reduce','reduceRight','flatMap','find','findIndex','some','every','at','join','concat','includes','indexOf','lastIndexOf','entries','values','keys','flat','toString','toLocaleString','valueOf','toJSON','findLast','findLastIndex','toSorted','toReversed','toSpliced','with','copyWithin','fill','pop','push','reverse','shift','sort','splice','unshift']
// It cannot be a real array (its length would be readable), but a script that asks
// must be told the same in a plan as in a run, or the two take different branches.
const __isArray=Array.isArray
Array.isArray=x=>__unknownArrays.has(x)||__isArray(x)
const __hydrate=(node,step,model,jobId)=>{
 if(node.kind==='file'){
  const o=Object.create(__fileProto)
  __placeholders.set(o,node.id)
  const fields=new Set(__fileFields)
  for(const f of node.extraFields)fields.add(f)
  for(const f of fields){
   if(f!=='url')Object.defineProperty(o,f,{enumerable:true,get(){__trap(step,model,jobId,node.path+'.'+f)}})
  }
  Object.defineProperty(o,Symbol.toPrimitive,{enumerable:false,value(){__trap(step,model,jobId,node.path)}})
  o.toString=()=>{__trap(step,model,jobId,node.path)}
  o.valueOf=()=>{__trap(step,model,jobId,node.path)}
  o.toJSON=()=>{__trap(step,model,jobId,node.path)}
  return o
 }
 if(node.kind==='array'){
  return node.items.map(item=>__hydrate(item,step,model,jobId))
 }
 if(node.kind==='unknown-array'){
  const o={}
  __unknownArrays.set(o,{step,model,jobId,path:node.path})
  for(let i=0;i<node.guaranteed.length;i++)o[i]=__hydrate(node.guaranteed[i],step,model,jobId)
  for(let i=node.guaranteed.length;i<64;i++){
   Object.defineProperty(o,String(i),{enumerable:false,get(){__trap(step,model,jobId,node.path+'['+i+']')}})
  }
  Object.defineProperty(o,'length',{enumerable:false,get(){__trap(step,model,jobId,node.path+'.length')}})
  Object.defineProperty(o,Symbol.iterator,{enumerable:false,get(){__trap(step,model,jobId,node.path+'.length')}})
  Object.defineProperty(o,Symbol.toPrimitive,{enumerable:false,value(){__trap(step,model,jobId,node.path+'.length')}})
  for(const m of __arrayMethods){
   Object.defineProperty(o,m,{enumerable:false,get(){__trap(step,model,jobId,node.path+'.length')}})
  }
  return o
 }
 if(node.kind==='object'){
  const o={}
  for(const k of Object.keys(node.props)){
   const child=node.props[k]
   if(child.kind==='trap'){
    Object.defineProperty(o,k,{enumerable:true,get(){__trap(step,model,jobId,child.path)}})
   }else{
    o[k]=__hydrate(child,step,model,jobId)
   }
  }
  Object.defineProperty(o,Symbol.toPrimitive,{enumerable:false,value(){__trap(step,model,jobId,node.path)}})
  o.toString=()=>{__trap(step,model,jobId,node.path)}
  o.valueOf=()=>{__trap(step,model,jobId,node.path)}
  o.toJSON=()=>{__trap(step,model,jobId,node.path)}
  return o
 }
 return undefined
}
const __mkPlanJob=wire=>{
 const j=Object.create(__jobProto)
 __planJobs.set(j,{token:wire.$planJob,jobId:wire.id})
 if(wire.id!==null)j.id=wire.id
 else Object.defineProperty(j,'id',{enumerable:true,get(){__trap(wire.step,wire.model,null,'id')}})
 Object.defineProperty(j,'costUsd',{enumerable:true,get(){__trap(wire.step,wire.model,wire.id,'costUsd')}})
 if(wire.result.kind==='trap'){
  Object.defineProperty(j,'result',{enumerable:true,get(){__trap(wire.step,wire.model,wire.id,wire.result.path)}})
 }else{
  j.result=__hydrate(wire.result,wire.step,wire.model,wire.id)
 }
 if(wire.assets.kind==='trap'){
  Object.defineProperty(j,'assets',{enumerable:true,get(){__trap(wire.step,wire.model,wire.id,wire.assets.path)}})
 }else{
  j.assets=__hydrate(wire.assets,wire.step,wire.model,wire.id)
 }
 return j
}
`

export function guestPrelude(mode: 'run' | 'plan'): string {
	const isPlan = mode === 'plan'
	return String.raw`
${isPlan ? PLAN_EXTRA : ''}
// Out of the script's sight: on the file itself, JSON.stringify(file) in a
// prompt would be another prompt, and another job to pay for.
const __sources=new WeakMap()
const __jobSources=new WeakMap()
const __fileProto={
 pull(to){
  ${isPlan ? `if(__placeholders.has(this))return __async('file.pull',{$placeholder:__placeholders.get(this)},to).then(__give)` : ''}
  return __async('file.pull',__ref(this),to).then(__give)
 },
}
// Undefined would be taken for a parameter left out, once the first step is paid.
Object.defineProperty(__fileProto,'url',{get(){throw new TypeError('A File has no url: give the File itself, as in { image_url: job.result.images[0] }. It is uploaded for you.')}})
const __jobProto={
 pull(dir){
  ${isPlan ? `if(__planJobs.has(this))return __async('job.pull',__planJobs.get(this).token,dir).then(__give)` : ''}
  return __async('job.pull',this.id,dir,__jobSources.get(this)).then(__give)
 },
}
const __made=(proto,x)=>{
 const o=Object.create(proto)
 for(const k of Object.keys(x))Object.defineProperty(o,k,{value:x[k],enumerable:true,writable:true,configurable:true})
 return o
}
const __is=(x,m)=>!!x&&typeof x==='object'&&typeof x[m]==='string'
const __ref=x=>{
 const s=__sources.get(x)
 return __is(x,'$file')?(s?{$file:x.$file,$source:s}:{$file:x.$file}):(s?{$from:x.$from,$source:s}:{$from:x.$from})
}
const __take=(x,d)=>{
 if(!x||typeof x!=='object'||d>32)return x
 ${
		isPlan
			? `if(__placeholders.has(x))return {$placeholder:__placeholders.get(x)}
 if(__planJobs.has(x))return {$job:__planJobs.get(x).token}
 if(__unknownArrays.has(x)){const u=__unknownArrays.get(x);__trap(u.step,u.model,u.jobId,u.path+'.length')}`
			: ''
 }
 if(__is(x,'$file')||__is(x,'$from'))return __ref(x)
 if(__is(x,'$job'))return {$job:x.id}
 if(Array.isArray(x))return x.map(v=>__take(v,d+1))
 const o={}
 for(const k of Object.keys(x))o[k]=__take(x[k],d+1)
 return o
}
const __give=x=>{
 if(!x||typeof x!=='object')return x
 ${
		isPlan
			? `if(__is(x,'$planJob'))return __mkPlanJob(x)
 if(x.$planNode)return __hydrate(x.$planNode,x.step,x.model,x.jobId)`
			: ''
 }
 if(Array.isArray(x))return x.map(__give)
 if(__is(x,'$file')){
  const o={}
  for(const k of Object.keys(x))if(k!=='$source')o[k]=__give(x[k])
  const f=__made(__fileProto,o)
  if(x.$source)__sources.set(f,x.$source)
  return f
 }
 if(__is(x,'$job')){
  const o={}
  for(const k of Object.keys(x))if(k!=='$jobSource')o[k]=__give(x[k])
  const j=__made(__jobProto,o)
  if(x.$jobSource)__jobSources.set(j,x.$jobSource)
  return j
 }
 const o={}
 for(const k of Object.keys(x))o[k]=__give(x[k])
 return o
}
const file=from=>{
 if(typeof from!=='string'||!from)throw new TypeError("file(from): a path, an https:// address or 'sha256:…'")
 const f=__made(__fileProto,{$from:from})
 __sources.set(f,{kind:'file',from})
 return f
}
const generate=async(model,params,options)=>__give(await __async('generate',model,__take(params,0),options))
const job=async id=>__give(await __async('job',id))
const ${VIEW}=x=>{
 ${
		isPlan
			? `if(__placeholders.has(x))return '<placeholder file>'
 if(__planJobs.has(x))return {job:__planJobs.get(x).jobId??'(pending)'}
 if(__unknownArrays.has(x))return '<unknown-length array>'`
			: ''
 }
 if(__is(x,'$file')){const {$file,...rest}=x;return rest}
 if(__is(x,'$from'))return 'file('+x.$from+')'
 if(__is(x,'$job'))return {job:x.id,result:x.result,costUsd:x.costUsd}
}
`
}

export const prelude = guestPrelude('run')
