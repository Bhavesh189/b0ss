// Mock laptop controller for testing the admin one-click switch.
import http from 'node:http';
let state = 'off'; const log=[];
const send=(res,code,body)=>{res.writeHead(code,{'content-type':'application/json','access-control-allow-origin':'*','access-control-allow-headers':'authorization,accept','access-control-allow-methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(body));};
http.createServer((req,res)=>{
  if(req.method==='OPTIONS') return send(res,204,{});
  log.push(req.method+' '+req.url);
  if(req.url==='/health') return send(res,200,{ok:true});
  if(!/^Bearer .+/.test(req.headers.authorization||'')) return send(res,401,{error:{code:'unauthorized',message:'no'}});
  if(req.url==='/v1/status') return send(res,200,{state,busy:false,api:{health:state==='on'?'ok':'down',db:state==='on'?'up':null,ai:state==='on'?'configured':null},services:[{service:'api',state:state==='on'?'running':'exited',status:state==='on'?'Up 5 seconds':'Exited'}],lastAction:null});
  const m=req.url.match(/^\/v1\/actions\/(start|stop|restart)$/);
  if(m&&req.method==='POST'){ const a=m[1]; state=a==='stop'?'stopping':'starting'; setTimeout(()=>{state=a==='stop'?'off':'on'},1200); return send(res,202,{ok:true,action:a}); }
  if(req.url.startsWith('/v1/logs')){res.writeHead(200,{'content-type':'text/event-stream','access-control-allow-origin':'*'});res.write('event: line\ndata: {"service":"api","text":"mock log line"}\n\n');return;}
  if(req.url==='/_log') return send(res,200,log);
  send(res,404,{error:{code:'not_found'}});
}).listen(8099,()=>console.log('mock controller on 8099'));
