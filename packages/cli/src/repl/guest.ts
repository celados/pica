// The guest's whole API (`docs/pica.d.ts`): `generate`, `file` and `job`.
// Bytes never enter it: a file is its hash or its address. Every rule is
// kept by the host (`host.ts`); this only gives values their methods.

/**
 * Names a script cannot reuse. `file` and `job` are not among them: `const job =
 * await generate(…)` is what anyone writes, and it only hides the function there.
 */
export const RESERVED = ['generate'] as const

/** The custom projection: a File shows its path, a Job its id and result. */
export const VIEW = '__picaView'

export const prelude = String.raw`
const __fileProto={
 pull(to){return __async('file.pull',__ref(this),to).then(__give)},
}
const __jobProto={
 pull(dir){return __async('job.pull',this.id,dir).then(__give)},
}
const __made=(proto,x)=>Object.assign(Object.create(proto),x)
const __is=(x,m)=>!!x&&typeof x==='object'&&typeof x[m]==='string'
const __ref=x=>__is(x,'$file')?{$file:x.$file}:{$from:x.$from}
const __take=(x,d)=>{
 if(!x||typeof x!=='object'||d>32)return x
 if(__is(x,'$file')||__is(x,'$from'))return __ref(x)
 if(__is(x,'$job'))return {$job:x.id}
 if(Array.isArray(x))return x.map(v=>__take(v,d+1))
 const o={}
 for(const k of Object.keys(x))o[k]=__take(x[k],d+1)
 return o
}
const __give=x=>{
 if(!x||typeof x!=='object')return x
 if(Array.isArray(x))return x.map(__give)
 const o={}
 for(const k of Object.keys(x))o[k]=__give(x[k])
 return __is(x,'$file')?__made(__fileProto,o):__is(x,'$job')?__made(__jobProto,o):o
}
const file=from=>{
 if(typeof from!=='string'||!from)throw new TypeError("file(from): a path, an https:// address or 'sha256:…'")
 return __made(__fileProto,{$from:from})
}
const generate=async(model,params,options)=>__give(await __async('generate',model,__take(params,0),options))
const job=async id=>__give(await __async('job',id))
const ${VIEW}=x=>{
 if(__is(x,'$file')){const {$file,...rest}=x;return rest}
 if(__is(x,'$from'))return 'file('+x.$from+')'
 if(__is(x,'$job'))return {job:x.id,result:x.result,costUsd:x.costUsd}
}
`
