/* global document,location,window,navigator,confirm */
const el=q=>document.querySelector(q),screen=el('#screen'),dialog=el('dialog')
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;')
const date=x=>x?new Date(x).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}):'Never'
const time=x=>x?date(x)+' · '+new Date(x).toISOString().slice(11,16):'Never'
const pill=(x,c='')=>'<span class="pill '+c+'">'+esc(x)+'</span>'
const btn=(name,id,cls='')=>'<button type="button" data-do="'+esc(id)+'" class="'+cls+'">'+esc(name)+'</button>'
const table=(heads,rows)=>'<div class="scroll"><table><thead><tr>'+heads.map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>'
const title=(h,p,b='')=>'<div class="flex spread"><div><h1>'+h+'</h1><p>'+p+'</p></div>'+b+'</div>'
const toggle=(k,label,on)=>'<label class="setting">'+label+'<input type="checkbox" class="toggle" name="'+k+'" '+(on?'checked':'')+'></label>'
const input=(key,label,type='text',extra='')=>'<label>'+label+'<input name="'+key+'" type="'+type+'" '+extra+'></label>'
const api=async(path,value)=>{
 const res=await fetch('./'+path,value?{method:'POST',headers:{'Content-Type':'application/json','X-Kairos-Dashboard':'1'},body:JSON.stringify(value)}:{})
 const obj=await res.json()
 if(!res.ok)throw Error(typeof obj.error==='string'?obj.error:'Request failed. Check permissions and sign in again.')
 return obj
}
let state,tab='pending',page=0,query=new URLSearchParams(),timer
const show=html=>{el('article').innerHTML=html+'<p id="error" role="alert"></p>';if(!dialog.open)dialog.showModal();dialog.scrollTop=0}
const notify=message=>{clearTimeout(timer);const box=el('aside');box.textContent=message;box.hidden=false;timer=setTimeout(()=>box.hidden=true,4500)}
const fail=e=>dialog.open?el('#error').textContent=e.message:notify(e.message)
el('#close').onclick=()=>dialog.close()
dialog.onclose=()=>el('article').replaceChildren()
const tier=k=>state.tools.some(t=>t.tier==='P'&&permitted(k,t))?'Proposals':state.tools.some(t=>t.tier==='L'&&permitted(k,t))?'Actions':'Read only'
const permitted=(k,t)=>k.scopes.includes(t.name)||t.groups.some(g=>k.scopes.includes(g))
function connection(){
 const {keys,usage:u,firm:f}=state
 return title('Assistant connection','Manage how assistants access your firm’s data.',btn('+  Create key','new','main'))+
 '<div class="metrics">'+[['Calls · 24 hours',u.day],['Calls · 7 days',u.week],['Blocked · 7 days',u.blocked],['Rate limited · 7 days',u.limits]].map(([k,v])=>'<div>'+k+'<b>'+Number(v).toLocaleString()+'</b></div>').join('')+'</div>'+
 '<div class="box"><h2>Access keys</h2>'+(keys.length?table(['Key name','Access','Created by','Created','Last used · UTC','Expires','Status',''],keys.map(k=>['<b>'+esc(k.name)+'</b><small>'+esc(k.key_id)+'</small>',tier(k),'Staff '+Number(k.created_by),date(k.created_at),time(k.last_used_at)+'<small>'+esc(k.last_used_ip)+'</small>',date(k.expires_at),pill(k.status,k.status==='active'?'green':'red'),k.status==='active'?btn('Manage','edit:'+k.id):''])):'<p>No keys yet. Create a read-only key to get started.</p>')+'</div>'+
 '<div class="grid"><div class="box"><h2>Connection details</h2><p>Set the remote MCP server URL in your assistant.</p><code>'+esc(state.endpoint)+'</code><p>Paste your key in the bearer token field. Keep it out of chat messages and shared documents.</p><div class="flex">'+btn('Copy URL','url')+btn('Test connection','test')+'</div></div>'+
 '<form class="box" id="settings"><h2>Firm permissions</h2>'+toggle('names','Share trader display names',f.share_names)+toggle('actions','Allow internal actions',f.allow_actions)+toggle('proposals','Allow proposals',f.allow_proposals)+toggle('digest','Daily activity email',f.daily_digest)+'<details><summary>Approval safeguards</summary>'+toggle('self','Prevent key owners approving their own proposals',f.no_self_approval)+input('threshold','Second reward approval above (minor units)','number','min="0" value="'+esc(f.rewards_four_eyes_threshold_minor)+'"')+'</details><button>Save settings</button></form></div>'
}
function manage(k){
 show('<h2>'+(k?'Manage '+esc(k.name):'Create access key')+'</h2><form id="key" data-id="'+(k?.id??'')+'">'+(k?'':input('name','Key name','text','required maxlength="80"')+input('days','Expiry in days','number','required min="1" max="730" value="365"')+input('ips','Allowed IP ranges, comma separated (optional)'))+
 '<p>Check your assistant provider’s data processing region before sharing firm data.</p><label>Preset<select id="preset"><option>Read only</option><option>Read and internal actions</option><option>Read, actions and proposals</option></select></label>'+
 toggle('share','Share display names if enabled by firm',k?.share_names)+'<details><summary>Choose individual tools</summary>'+state.tools.map(t=>'<label><input name="scopes" value="'+t.name+'" type="checkbox" data-tier="'+t.tier+'" '+((k?permitted(k,t):t.tier==='R')?'checked ':'')+(t.tier==='L'&&!state.firm.allow_actions||t.tier==='P'&&!state.firm.allow_proposals?'disabled':'')+'> '+t.name+'</label>').join('')+'</details><button class="main">'+(k?'Save access':'Create key')+'</button></form>'+
 (k?'<p class="sub">Key lifecycle</p><p>Rotation allows a 14-day overlap. Exposure revokes the current key immediately and creates its replacement.</p><div class="flex">'+btn('Rotate','rotate:'+k.id)+btn('Revoke','revoke:'+k.id,'danger')+btn('Key was exposed','exposed:'+k.id,'danger')+'</div>':''))
 const preset=el('#preset')
 if(k)preset.selectedIndex=['Read only','Actions','Proposals'].indexOf(tier(k))
 preset.onchange=()=>document.querySelectorAll('[data-tier]').forEach(x=>x.checked=!x.disabled&&'RLP'.indexOf(x.dataset.tier)<=preset.selectedIndex)
}
const ages=ms=>Math.max(0,Math.floor(ms/3600000))+'h'
const words=s=>esc(s).replaceAll('_',' ')
function approvals(){
 const list=state.proposals.filter(p=>tab==='pending'?p.state==='pending':tab==='closed'?['expired','stale'].includes(p.state):!['pending','expired','stale'].includes(p.state))
 return title('Assistant approvals','Review proposed changes before they affect an account.')+'<div class="tabs">'+[['pending','Pending'],['decided','Decided'],['closed','Expired and stale']].map(([k,label])=>btn(label,'tab:'+k,tab===k?'selected':'')).join('')+'</div><div class="box">'+
 (list.length?table(['Change','Target','Proposed by','Age','Time left','Status',''],list.map(p=>[pill(words(p.kind),/reward|ban|breach|cancel/.test(p.kind)?'red':'amber'),esc(p.target.label),esc(p.name),ages(Date.now()-Date.parse(p.created)),p.state==='pending'?ages(Date.parse(p.expires)-Date.now()):'N/A',pill(p.state==='pending'&&p.first?'Second approval':p.state),btn('Review','view:'+p.ref)])):'No matching proposals.')+'</div>'
}
const link=t=>/^\/(?!\/)[a-zA-Z0-9_/?=&.-]*$/.test(t.path)?'<a href="'+esc(t.path)+'">'+esc(t.label)+'</a>':esc(t.label)
async function view(ref){
 const p=(await api('state?ref='+encodeURIComponent(ref))).proposals.find(x=>x.ref===ref)
 const amount=p.snapshot.amount_minor!=null?' · '+esc(p.snapshot.currency)+' '+(Number(p.snapshot.amount_minor)/100).toFixed(2)+' · Account '+esc(p.current.standing):''
 const change=words(p.kind)+' for '+esc(p.target.label)+amount+Object.entries(p.params).map(([k,v])=>v==null?'':'<br>'+words(k)+': '+esc(v)).join('')
 show('<h2>Review proposal</h2><p>'+(p.kind==='account_suspend'?'To reverse a suspension, propose an unlock.':'No automatic undo. Check the underlying record before confirming.')+'</p>'+pill(p.state)+'<p class="sub">Exact change</p><b>'+change+'</b><p class="sub">From the assistant · untrusted text</p><p class="plain">'+esc(p.rationale)+'</p><p class="sub">Evidence</p>'+[p.target,...p.evidence].map(link).join(' · ')+'<p class="sub">Target check</p>'+table(['Field','Proposed at','Current'],Object.keys({...p.snapshot,...p.current}).map(k=>[words(k),esc(p.snapshot[k]),'<span class="'+(p.snapshot[k]!==p.current[k]?'changed':'')+'">'+esc(p.current[k])+'</span>']))+(p.destinationChanged?'<p>Reward destination changed.</p>':'')+
 (p.can?'<div class="flex">'+btn('Approve','approve','main')+btn('Reject','reject','danger')+'</div>':'<p>'+esc(p.decision??'No decision available for this session.')+'</p>'))
 for(const choice of ['approve','reject']){
  const b=el('[data-do="'+choice+'"]');if(!b)continue
  b.onclick=()=>show('<h2>Confirm '+(choice==='approve'?'approval':'rejection')+'</h2><b>'+change+'</b><form id="decision" data-ref="'+p.ref+'" data-version="'+Number(p.version)+'" data-choice="'+choice+'"><label>Decision note<textarea maxlength="500" name="note" '+(choice==='reject'?'required':'')+'></textarea></label><button class="main">Confirm '+choice+'</button></form>')
 }
}
function activity(){
 return title('Assistant activity','Search your firm’s audit records. All times are UTC.','<a href="./activity.csv" download>Export CSV</a>')+'<form id="search" class="inline">'+['tool','key','outcome','day'].map(k=>'<input aria-label="'+k+'" name="'+k+'" type="'+(k==='day'?'date':'text')+'" placeholder="'+({tool:'Tool name',key:'Key ID',outcome:'Outcome'})[k]+'" value="'+esc(query.get(k))+'">').join('')+'<button class="main">Search</button>'+btn('Reset','reset')+'</form><div class="box">'+
 (state.activity.length?table(['Time','Tool or event','Key','Tier','Outcome','Rows','Duration'],state.activity.slice(0,50).map(x=>[time(x.at),esc(x.tool??x.kind),esc(x.key_id),esc(x.tier),pill(x.outcome,x.outcome==='ok'?'green':'amber'),esc(x.row_count),x.duration_ms==null?'':Number(x.duration_ms)+' ms'])):'No matching events.')+'</div><div class="tabs">'+(page?btn('Previous','prev'):'')+(state.activity.length>50?btn('Next','next'):'')+'</div>'
}
async function render(){
 state=await api('state?'+query.toString()+'&page='+page)
 const route=state.admin?location.hash.slice(1)||'connection':'approvals'
 el('#firm').textContent=state.firm.display_name+(state.firm.sandbox?' · Sandbox':'')
 el('nav').innerHTML=(state.admin?['connection','approvals','activity']:['approvals']).map(k=>'<a class="'+(route===k?'active':'')+'" href="#'+k+'">'+k[0].toUpperCase()+k.slice(1)+(k==='approvals'?' '+pill(state.proposals.filter(p=>p.state==='pending').length):'')+'</a>').join('')
 screen.innerHTML=route==='approvals'?approvals():route==='activity'?activity():connection()
}
async function saved(out){
 if(out.key)show('<h2>Copy your key now</h2><p>This is the only time it will be visible. Store it securely.</p><code id="secret">'+esc(out.key)+'</code>'+btn('Copy key','copy','main'))
 else {dialog.close();notify(out.state?'Proposal: '+out.state:'Saved')}
 await render()
}
document.addEventListener('click',async e=>{
 const [op,id]=(e.target.dataset.do??'').split(':')
 try{
  if(op==='new'||op==='edit')manage(state.keys.find(k=>k.id===id))
  if(op==='view')await view(id)
  if(op==='tab'){tab=id;screen.innerHTML=approvals()}
  if(op==='reset'){query=new URLSearchParams();page=0;await render()}
  if(op==='next'||op==='prev'){page+=op==='next'?1:-1;await render()}
  if(op==='url'||op==='copy'){await navigator.clipboard.writeText(op==='url'?state.endpoint:el('#secret').textContent);e.target.textContent='Copied'}
  if(op==='test')show('<h2>Test connection</h2><form id="test">'+input('key','Bearer key','password','required autocomplete="off"')+'<button class="main">Test firm profile</button></form>')
  if(['rotate','revoke','exposed'].includes(op)&&confirm('Confirm key action: '+op+'?'))await saved(await api('manage',{op,id}))
 }catch(error){fail(error)}
})
document.addEventListener('submit',async e=>{
 e.preventDefault();const f=e.target,d=new FormData(f),v=Object.fromEntries(d)
 const submit=e.submitter;if(submit)submit.disabled=true
 try{
  if(f.id==='search'){query=new URLSearchParams(Object.entries(v).filter(([,x])=>x));page=0;await render();return}
  if(f.id==='test'){const r=await api('test',{key:v.key});show('<h2>Connected</h2><p>Firm profile: '+esc(r.data.firm)+'</p>');return}
  if(f.id==='decision'){await saved(await api('decide',{ref:f.dataset.ref,version:Number(f.dataset.version),approve:f.dataset.choice==='approve',note:v.note}));return}
  const payload=f.id==='settings'?{op:'settings',names:!!v.names,actions:!!v.actions,proposals:!!v.proposals,digest:!!v.digest,self:!!v.self,threshold:v.threshold===''?null:Number(v.threshold)}:
   {scopes:d.getAll('scopes'),share:!!v.share,...(f.dataset.id?{op:'scopes',id:f.dataset.id}:{op:'create',name:v.name,days:Number(v.days),ips:v.ips.split(',').map(x=>x.trim()).filter(Boolean)})}
  await saved(await api('manage',payload))
 }catch(error){fail(error)}finally{if(submit)submit.disabled=false}
})
window.onhashchange=()=>{dialog.close();render().catch(fail)}
render().catch(fail)
