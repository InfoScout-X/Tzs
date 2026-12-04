// reuse-exempt: isolated installed-product acceptance probe
import assert from 'node:assert/strict'
import { createServer } from 'node:http'; import { crc32, deflateSync } from 'node:zlib'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
const entry=process.argv[2], output=process.argv[3]
const root=await mkdtemp(join(output,'s10-electron-'))
const at=name=>join(root,name)
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(systemroot|windir|path|pathext|comspec|programfiles(?:\(x86\))?|programdata|systemdrive|number_of_processors|processor_architecture|username)$/i.test(key)))
Object.assign(env,{TMP:at('tmp'),TEMP:at('tmp'),APPDATA:at('appdata'),LOCALAPPDATA:at('local'),USERPROFILE:at('home'),HOME:at('home'),TZS_STATE_DIR:at('state'),DSH_HOME:at('dsh'),TZS_DISABLE_GPU:'1',LANG:'en_US.UTF-8'})
await Promise.all(['tmp','appdata','local','home/Documents','state','dsh','profile','workspace'].map(n=>mkdir(at(n),{recursive:true})))
const answered='S10 isolated renderer streamed answer'
const sent='S10 packaged direct chat marker'
const requests=[]; const attachment=at('workspace/s10-diagram.png')
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b}
const chunk=(tag,data)=>{const bytes=Buffer.concat([Buffer.from(tag),data]);return Buffer.concat([u32(data.length),bytes,u32(crc32(bytes))])}
const header=Buffer.concat([u32(64),u32(64),Buffer.from([8,2,0,0,0])])
await writeFile(attachment,Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc(64*(1+64*3)))),chunk('IEND',Buffer.alloc(0))]))
const stub=createServer(async(req,res)=>{
  try{
    let raw='';for await(const c of req)raw+=c
    const body=JSON.parse(raw)
    requests.push({path:req.url,stream:body.stream===true,hasMarker:JSON.stringify(body.messages).includes(sent),hasImage:JSON.stringify(body.messages).includes('image/png')})
    if(!body.stream){
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({id:'fixture',type:'message',role:'assistant',model:'fixture',content:[{type:'text',text:'S10 Fixture Title'}],stop_reason:'end_turn',usage:{input_tokens:20,output_tokens:4}}))
      return
    }
    res.writeHead(200,{'content-type':'text/event-stream'})
    for(const frame of [{type:'message_start',message:{usage:{input_tokens:20,output_tokens:0}}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:answered}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:6}},{type:'message_stop'}]){
      res.write('data: '+JSON.stringify(frame)+'\n\n')
      await delay(40)
    }
    res.end()
  }catch{res.writeHead(400);res.end()}
})
stub.listen(0,'127.0.0.1');await once(stub,'listening')
Object.assign(env,{TZS_HOME:at('dsh'),TZS_TELEMETRY_DISABLED:'1',TZS_MESSAGES_BASE_URL:'http://127.0.0.1:'+stub.address().port,TZS_MESSAGES_MODEL:'fixture',TZS_MESSAGES_CONTEXT_WINDOW:'262144',ANTHROPIC_API_KEY:'loopback-fixture-key'})
async function retry(fn,label,attempts=90){
  let value
  for(let i=0;i<attempts;i++){
    try { value=await fn(); if(value) return value } catch(e){value=e.message}
    await delay(350)
  }
  throw Error(label+': '+JSON.stringify(value))
}
async function launch(){
  await rm(at('profile/DevToolsActivePort'),{force:true})
  const shell=spawn(entry,['--user-data-dir='+at('profile'),'--remote-debugging-port=0','--lang=en-US','--no-first-run'],{env,cwd:root,stdio:'ignore',windowsHide:true})
  const exited=once(shell,'exit')
  let ws, count=0
  function command(method,params){
    const id=++count
    return new Promise((ok,fail)=>{
      const timeout=setTimeout(()=>{ws.removeEventListener('message',listener);fail(Error(method+' timeout'))},3000)
      function listener(event){
        const message=JSON.parse(event.data)
        if(message.id!==id)return
        clearTimeout(timeout); ws.removeEventListener('message',listener)
        if(message.error||message.result?.exceptionDetails)fail(Error(method+' failed: '+JSON.stringify(message.error??message.result.exceptionDetails)))
        else ok(message.result)
      }
      ws.addEventListener('message',listener)
      ws.send(JSON.stringify({id,method,params}))
    })
  }
  const evaluate=async expression=>(await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})).result.value
  async function stop(){
    if(ws?.readyState===WebSocket.OPEN)await evaluate('void setTimeout(()=>window.close(),75);true').catch(()=>{})
    ws?.close()
    await Promise.race([exited.catch(()=>{}),delay(3500)])
    if(shell.exitCode===null && shell.signalCode===null && shell.pid){
      spawnSync('taskkill.exe',['/PID',String(shell.pid),'/T','/F'],{stdio:'ignore',windowsHide:true})
      await Promise.race([exited.catch(()=>{}),delay(1500)])
    }
    return shell.exitCode
  }
  try{
    const page=await retry(async()=>{
      if(shell.exitCode!==null)throw Error('Electron exit '+shell.exitCode)
      const port=(await readFile(at('profile/DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]
      return (await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(1500)})).json()).find(x=>x.type==='page'&&x.url.startsWith('http://127.0.0.1'))
    },'main window')
    ws=new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail})
    const conn=await retry(async()=>{const c=await evaluate('window.tzsShell?.getHostConnection()');return c?.token?c:null},'Host connection')
    assert.equal(new URL(conn.origin).hostname,'127.0.0.1')
    const headers={authorization:'Bearer '+conn.token,'x-tzs-request':'1','content-type':'application/json'}
    async function rpc(method,args={}){
      const res=await fetch(conn.origin+'/api/'+method,{method:'POST',headers,body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload:{args}})})
      const payload=await res.json()
      assert.equal(res.status,200,method)
      assert.equal(payload.result?.ok,true,method+': '+JSON.stringify(payload))
      return payload.result.value
    }
    async function seedFixture(){
      const response=await fetch(conn.origin+'/api/v1/sessions',{method:'POST',headers,body:JSON.stringify({workspaceDir:at('workspace'),provider:'anthropic-messages',modelId:'fixture',permissionPreset:'workspace-write'})})
      const data=await response.json()
      assert.equal(response.status,201,'creating isolated fixture session')
      return data.sessionId
    }
    async function sessionPermission(id){
      const response=await fetch(conn.origin+'/api/v1/sessions/'+encodeURIComponent(id),{headers})
      assert.equal(response.status,200)
      return (await response.json()).permissionPreset
    }
    const create=async()=> (await rpc('session/create',{request:{cwd:at('workspace')}})).sessionId
    const matches=/^(Workspace Write|Full access|\u5de5\u4f5c\u533a\u5185\u4fee\u6539|\u5b8c\u5168\u6743\u9650)$/i
    const visible = "(b)=>b.getClientRects().length>0&&!b.disabled&&!b.closest('[inert]')"
    const row="()=>Array.from(document.querySelectorAll('[role=dialog] button[aria-haspopup=menu]')).find(b=>("+visible+")(b)&&"+matches+".test(b.innerText.trim()))"
    const selected=async()=>evaluate('(()=>{const b=('+row+')();return b?.innerText.trim()??null})()')
    async function openSettings(){
      await retry(()=>evaluate("Boolean(document.querySelector('[data-composer-input]'))"),'renderer composer',40)
      if (!await selected()) {
        await retry(()=>evaluate("(()=>{const b=Array.from(document.querySelectorAll('button[data-signed-out],button[aria-haspopup=menu]')).find(x=>x.getClientRects().length&&!x.disabled&&(x.hasAttribute('data-signed-out')||/account menu/i.test(x.getAttribute('aria-label')??'')));if(!b)return false;b.click();return true})()"),'account menu',45).catch(async e=>{const x=await evaluate("Array.from(document.querySelectorAll('button')).filter(b=>b.getClientRects().length).slice(0,30).map(b=>[b.getAttribute('aria-label'),b.getAttribute('data-signed-out'),b.innerText?.slice(0,60)])");throw Error(e.message+' '+JSON.stringify(x))})
        await retry(()=>evaluate("(()=>{const b=Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.getClientRects().length && /^Settings\\b/i.test(b.innerText.trim()));if(!b||b.disabled)return false;b.click();return true})()"),'Settings menu item',20)
        await retry(()=>evaluate("Boolean(document.querySelector('[data-shortcut-modal=settings]'))"),'Settings dialog',25)
        if(!await selected()) await evaluate("(()=>{const b=Array.from(document.querySelectorAll('[data-shortcut-modal=settings] button')).find(x=>/^General$/i.test(x.innerText.trim())&&x.getClientRects().length);if(!b)return false;b.click();return true})()")
        const settings=await retry(()=>selected(),'General permission row',25).catch(()=>null)
        if(settings) return settings
      }
      for(const modifiers of [2,3]){
        if(await selected())break
        const keys={key:',',code:'Comma',windowsVirtualKeyCode:188,nativeVirtualKeyCode:188,modifiers}
        await command('Input.dispatchKeyEvent',{type:'rawKeyDown',...keys})
        await command('Input.dispatchKeyEvent',{type:'keyUp',...keys})
        for(let i=0;i<10&&!await selected();i++)await delay(250)
      }
      if(!await selected()){
        const info=await evaluate("Array.from(document.querySelectorAll('button,[role=dialog]')).filter(el=>el.getClientRects().length).slice(0,50).map(el=>({s:el.innerText?.trim().slice(0,100),a:el.getAttribute('aria-label'),title:el.title}))")
        throw Error('Permission row missing: '+JSON.stringify(info))
      }
      return selected()
    }
    async function setFull(){
      assert.equal(await evaluate('(()=>{const b=('+row+')();if(!b)return false;b.click();return true})()'),true)
      const menu=String.raw`(()=>{const b=Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>!b.disabled&&/^(Full access|\u5b8c\u5168\u6743\u9650)$/i.test(b.innerText.trim()));if(!b)return false;b.click();return true})()`
      await retry(()=>evaluate(menu),'Full access menu option',20)
      await retry(()=>evaluate("(()=>{const b=Array.from(document.querySelectorAll('[role=dialog] input[type=checkbox],[role=dialog] [role=checkbox]')).find(b=>b.getClientRects().length);if(!b)return false;b.click();return true})()"),'explicit acknowledgement',20)
      const yes=String.raw`(()=>{const b=Array.from(document.querySelectorAll('[role=dialog] button')).find(b=>!b.disabled&&/^(Enable Full access|\u542f\u7528\u5b8c\u5168\u6743\u9650)$/i.test(b.innerText.trim()));if(!b)return false;b.click();return true})()`
      await retry(()=>evaluate(yes),'confirm Full access',20)
      return retry(async()=>{const s=await selected();return /^(Full access|\u5b8c\u5168\u6743\u9650)$/i.test(s)?s:null},'selected label',30)
    }
    return {seedFixture,evaluate,command,stop, rpc, create, sessionPermission, openSettings, setFull}
  }catch(e){await stop();throw e}
}
let app
try{
  app=await launch()
  assert.ok(app.evaluate && app.command,'missing local probe controls')
  await retry(()=>app.evaluate("Boolean(document.querySelector('[data-composer-input][contenteditable=true]'))"),'editable composer',45)
  const id=await app.seedFixture()
  assert.ok(id)
  await app.stop()
  app=await launch()
  const row=JSON.stringify('[data-row-key="session:'+id+'"]')
  await retry(()=>app.evaluate("(()=>{let b=document.querySelector("+row+");if(!b){document.querySelector('[data-row-key^=\"workspace:\"][aria-expanded=false]')?.click();return false} b.click();return true})()"),'fixture session row',45)
  await delay(600)
  await app.evaluate("document.querySelector('[data-composer-input]').focus();true")
  await app.command('Input.insertText',{text:sent})
  await app.evaluate("window.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));true")
  await delay(1800)
  const rootNode=(await app.command('DOM.getDocument',{})).root.nodeId
  const fileInput=(await app.command('DOM.querySelector',{nodeId:rootNode,selector:'input[type=file]:not(:disabled)'})).nodeId
  assert.ok(fileInput,'renderer file input unavailable in fixture session')
  await app.command('DOM.setFileInputFiles',{nodeId:fileInput,files:[attachment]})
  await retry(()=>app.evaluate("document.body.innerText.includes('s10-diagram.png') || Boolean(document.querySelector('[title*=s10-diagram],[alt*=s10-diagram],[aria-label*=s10-diagram]'))"),'attached filename in renderer',30).catch(async error=>{console.log(JSON.stringify({phase:'attachment',text:(await app.evaluate('document.body.innerText')).slice(-2300)}));throw error})
  const select="(()=>{const e=document.querySelector('[data-composer-input]');return Array.from(e.closest('form')?.querySelectorAll('button')??document.querySelectorAll('button')).filter(b=>b.getClientRects().length).map(b=>[b.getAttribute('aria-label'),b.title,b.type,b.disabled,b.innerText.trim()]).slice(-28)})()"
  const buttons=await app.evaluate(select)
  console.log(JSON.stringify({phase:'composer',buttons}))
  const click=await retry(()=>app.evaluate("(()=>{const b=Array.from(document.querySelectorAll('button')).find(b=>b.getClientRects().length && !b.disabled && (b.type==='submit'||/^(send message|发送消息|发送)$/i.test(b.getAttribute('aria-label')||b.title||b.innerText.trim())));if(!b)return false;b.click();return true})()"),'attachment uploaded and send enabled',35).catch(async e=>{const state=await app.evaluate("({text:document.body.innerText,buttons:Array.from(document.querySelectorAll('[aria-label*=s10-diagram],[role=alert]')).map(x=>[x.getAttribute('aria-label'),x.title,x.textContent]),net:performance.getEntriesByType('resource').filter(r=>/upload|attachment/.test(r.name)).map(r=>({path:new URL(r.name).pathname,status:r.responseStatus}))})");console.log(JSON.stringify({phase:'attachment-send',state}));throw e})
  if(!click){
    const keys={key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13}
    await app.command('Input.dispatchKeyEvent',{type:'rawKeyDown',...keys})
    await app.command('Input.dispatchKeyEvent',{type:'keyUp',...keys})
  }
  await retry(()=>app.evaluate('document.body.innerText.includes('+JSON.stringify(answered)+')'),'streamed response in Electron',40).catch(async error=>{console.log(JSON.stringify({phase:'no-answer',requests,text:(await app.evaluate('document.body.innerText')).slice(-4000)}));throw error})
  assert.ok(requests.some(r=>r.stream&&r.hasMarker&&r.hasImage),'no streamed message call carrying both typed text and image')
  const shellExit=await app.stop();app=null
  const result={nativeComposer:true,click,observedAnswer:true,requests,shellExit}
  await writeFile(join(output,'s10-native-attachment-report.json'),JSON.stringify(result,null,2))
  console.log(JSON.stringify(result))
}finally{if(app)await app.stop();stub.close()}
