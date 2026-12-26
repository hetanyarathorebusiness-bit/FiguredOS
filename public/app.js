const $ = (id) => document.getElementById(id);
let leadsCache = [];
let toastTimer;
let editingLeadId = null;

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 2600);
}
function fmtDate(value, withTime = false) {
  if (!value) return "Not scheduled";
  const d = new Date(value);
  return d.toLocaleDateString("en-IN", { day:"numeric", month:"short", ...(withTime ? {hour:"2-digit",minute:"2-digit"} : {}) });
}
function stageLabel(s) { return ({ "new":"New", "contacted":"Contacted", "qualified":"Qualified", "follow-up":"Follow-up", "counselling":"Counselling", "enrolled":"Enrolled", "lost":"Lost" })[s] || s; }
function stageClass(s) { return "stage-" + String(s).replace(/[^a-z-]/g,""); }
function showApp() { $("loginView").classList.add("hidden"); $("appView").classList.remove("hidden"); $("today").textContent = new Date().toLocaleDateString("en-IN",{weekday:"short",day:"numeric",month:"short",year:"numeric"}); loadDashboard(); }
async function checkSession() { try { const me = await api("/api/me"); if (me.authenticated) showApp(); } catch {} }
$("loginForm").addEventListener("submit", async e => {
  e.preventDefault(); $("loginError").textContent = "";
  try { await api("/api/login",{method:"POST",body:JSON.stringify({password:$("password").value})}); showApp(); }
  catch(err) { $("loginError").textContent = err.message; }
});
$("logoutBtn").addEventListener("click", async () => { await api("/api/logout",{method:"POST"}); location.reload(); });
function go(page) {
  ["dashboard","leads","followups","counselling","reports","integrations"].forEach(p => $(p+"Page").classList.toggle("hidden",p!==page));
  document.querySelectorAll(".nav-item").forEach(b => b.classList.toggle("active",b.dataset.page===page));
  $("pageTitle").textContent = ({dashboard:"Overview",leads:"Enquiries",followups:"Follow-ups",counselling:"Counselling",reports:"Reports",integrations:"Integrations"})[page];
  $("crumb").textContent = page.toUpperCase();
  if(page==="dashboard") loadDashboard(); if(page==="leads") loadLeads(); if(page==="followups") loadFollowups(); if(page==="counselling") loadCounselling(); if(page==="reports") loadReports(); if(page==="integrations") loadZohoStatus();
}
document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>go(b.dataset.page)));
document.querySelectorAll("[data-goto]").forEach(b=>b.addEventListener("click",()=>go(b.dataset.goto)));
function openModal() { editingLeadId=null; $("leadForm").reset(); $("formError").textContent=""; $("modalTitle").textContent="Add an enquiry"; $("leadModal").classList.remove("hidden"); }
function toLocalInput(value) { if(!value) return ""; const d=new Date(value); const local=new Date(d.getTime()-d.getTimezoneOffset()*60000); return local.toISOString().slice(0,16); }
function openEditModal(id) { const lead=leadsCache.find(x=>String(x.id)===String(id)); if(!lead)return; editingLeadId=String(id); $("leadForm").reset(); $("formError").textContent=""; $("modalTitle").textContent="Update enquiry"; for(const [key,value] of Object.entries(lead)) { const field=$("leadForm").elements.namedItem(key); if(field) field.value=["next_follow_up","counselling_at"].includes(key)?toLocalInput(value):(value??""); } $("leadModal").classList.remove("hidden"); }
function closeModal() { $("leadModal").classList.add("hidden"); }
$("addLeadTop").addEventListener("click",openModal); $("addLeadBtn").addEventListener("click",openModal);
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",closeModal));
$("leadForm").addEventListener("submit",async e=>{
  e.preventDefault(); $("formError").textContent="";
  const body=Object.fromEntries(new FormData(e.target).entries());
  for(const key of ["next_follow_up","counselling_at"]) if(body[key]) body[key]=new Date(body[key]).toISOString(); else body[key]=null;
  try { await api(editingLeadId?("/api/leads/"+editingLeadId):"/api/leads",{method:editingLeadId?"PATCH":"POST",body:JSON.stringify(body)}); closeModal(); toast(editingLeadId?"Enquiry updated.":"Enquiry added to your pipeline."); editingLeadId=null; loadDashboard(); if(!$("leadsPage").classList.contains("hidden"))loadLeads(); }
  catch(err){$("formError").textContent=err.message;}
});
async function loadDashboard(){
  try{
    const d=await api("/api/dashboard"); const t=d.totals;
    $("statTotal").textContent=t.total; $("statNew").textContent=t.new_this_month; $("statActive").textContent=t.active; $("statOverdue").textContent=t.overdue;
    $("navLeadCount").textContent=t.total;
    const order=["new","contacted","qualified","follow-up","counselling","enrolled","lost"];
    const counts=Object.fromEntries(d.statuses.map(x=>[x.status,x.count])); const max=Math.max(1,...Object.values(counts));
    $("pipelineBars").innerHTML=order.map(s=>`<div class="bar-row"><span>${stageLabel(s)}</span><div class="bar-track"><div class="bar-fill" style="width:${(counts[s]||0)/max*100}%"></div></div><strong>${counts[s]||0}</strong></div>`).join("");
    $("upcomingList").innerHTML=d.upcoming.length?d.upcoming.map(x=>{const dt=new Date(x.next_follow_up);return `<div class="compact-item"><div class="date-tile">${dt.toLocaleDateString("en-IN",{day:"2-digit",month:"short"})}</div><div><strong>${esc(x.full_name)}</strong><small>${esc(x.program||"Enquiry")} · ${esc(stageLabel(x.status||""))}</small></div><span class="due">${dt<Date.now()?"Overdue":dt.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"})}</span></div>`;}).join(""):'<div class="empty">No follow-ups scheduled yet.</div>';
    $("recentList").innerHTML=d.recent.length?d.recent.map(x=>`<div class="recent-row"><div><strong>${esc(x.full_name)}</strong><small>Updated ${fmtDate(x.updated_at)}</small></div><span class="badge-stage ${stageClass(x.status)}">${stageLabel(x.status)}</span><span>${fmtDate(x.created_at)}</span><span></span></div>`).join(""):'<div class="empty">Your latest enquiries will appear here.</div>';
  }catch(e){toast(e.message);}
}
async function loadLeads(){
  try{
    const q=encodeURIComponent($("searchInput").value||"");const status=encodeURIComponent($("statusFilter").value||"all");
    leadsCache=await api("/api/leads?q="+q+"&status="+status); $("navLeadCount").textContent=leadsCache.length; const members=[...new Set(leadsCache.map(x=>x.assigned_to).filter(Boolean))]; $("teamMembers").innerHTML=members.map(x=>`<option value="${esc(x)}"></option>`).join("");
    $("leadsTable").innerHTML=leadsCache.length?leadsCache.map(l=>`<tr><td><strong>${esc(l.full_name)}</strong><small>${esc(l.email||l.phone||"No contact details")}</small></td><td>${esc(l.program||"—")}</td><td><span class="badge-stage ${stageClass(l.status)}">${stageLabel(l.status)}</span></td><td><span class="score">${l.score}/100</span></td><td>${fmtDate(l.next_follow_up,true)}</td><td><button class="row-action" data-edit="${l.id}">Update stage</button></td></tr>`).join(""):'<tr><td colspan="6" class="empty">No matching enquiries. Add your first one.</td></tr>';
    document.querySelectorAll("[data-edit]").forEach(b=>b.addEventListener("click",()=>openEditModal(b.dataset.edit)));
  }catch(e){toast(e.message);}
}
async function quickUpdate(id){
  const lead=leadsCache.find(x=>String(x.id)===String(id)); if(!lead)return;
  const next=prompt("Update stage for "+lead.full_name+"\nEnter: new, contacted, qualified, follow-up, counselling, enrolled, lost",lead.status);
  if(next===null)return; const allowed=["new","contacted","qualified","follow-up","counselling","enrolled","lost"];
  if(!allowed.includes(next.trim())){toast("Please enter a valid stage.");return;}
  try{await api("/api/leads/"+id,{method:"PATCH",body:JSON.stringify({status:next.trim()})});toast("Lead stage updated.");loadLeads();}
  catch(e){toast(e.message);}
}
async function loadFollowups(){
  try{
    const list=await api("/api/leads"); const items=list.filter(x=>x.next_follow_up&& !["enrolled","lost"].includes(x.status)).sort((a,b)=>new Date(a.next_follow_up)-new Date(b.next_follow_up));
    $("followupList").innerHTML=items.length?items.map(x=>{const d=new Date(x.next_follow_up);return `<div class="followup-row"><div class="followup-date"><div>${d.toLocaleDateString("en-IN",{month:"short"}).toUpperCase()}<span>${d.getDate()}</span></div></div><div class="followup-info"><strong>${esc(x.full_name)}</strong><p>${esc(x.program||"Enquiry")} · ${esc(x.phone||x.email||"No contact")} · ${d.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"})}</p></div><span class="followup-state">${d<Date.now()?"OVERDUE":"UPCOMING"}</span></div>`;}).join(""):'<div class="empty">No follow-ups scheduled. Add a next-action date to an enquiry.</div>';
  }catch(e){toast(e.message);}
}
async function loadCounselling(){
 try{const items=await api("/api/counselling");$("counsellingList").innerHTML=items.length?items.map(x=>{const d=new Date(x.counselling_at),past=d<Date.now();return `<div class="followup-row"><div class="followup-date"><div>${d.toLocaleDateString("en-IN",{month:"short"}).toUpperCase()}<span>${d.getDate()}</span></div></div><div class="followup-info"><strong>${esc(x.full_name)}</strong><p>${esc(x.program||"Enquiry")} · ${esc(x.assigned_to||"Unassigned")} · ${esc(x.counselling_mode||"Mode not set")}</p><p>${esc(x.phone||x.email||"No contact details")} ${x.counselling_notes?"· "+esc(x.counselling_notes):""}</p></div><span class="followup-state">${past?"PAST":"UPCOMING"} · ${d.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"})}</span><button class="row-action" data-counselling-edit="${x.id}">Manage</button></div>`;}).join(""):'<div class="empty">No counselling sessions scheduled. Add a date to an enquiry to see it here.</div>';document.querySelectorAll("[data-counselling-edit]").forEach(b=>b.addEventListener("click",()=>{go("leads");loadLeads().then(()=>openEditModal(b.dataset.counsellingEdit));}));}catch(e){toast(e.message);}
}
async function loadReports(){
 try{const r=await api("/api/reports");const maxStage=Math.max(1,...r.stages.map(x=>x.count)),maxSource=Math.max(1,...r.sources.map(x=>x.count));$("reportStages").innerHTML=r.stages.length?r.stages.map(x=>`<div class="bar-row"><span>${esc(stageLabel(x.status))}</span><div class="bar-track"><div class="bar-fill" style="width:${x.count/maxStage*100}%"></div></div><strong>${x.count}</strong></div>`).join(""):'<div class="empty">No pipeline data yet.</div>';$("reportSources").innerHTML=r.sources.length?r.sources.map(x=>`<div class="bar-row"><span>${esc(x.source)}</span><div class="bar-track"><div class="bar-fill" style="width:${x.count/maxSource*100}%"></div></div><strong>${x.count}</strong></div>`).join(""):'<div class="empty">No source data yet.</div>';$("reportMonthly").innerHTML=r.monthly.length?r.monthly.map(x=>`<div class="recent-row"><strong>${esc(x.month)}</strong><span>${x.enquiries} enquiries</span><span>${x.enrolled} enrolled</span></div>`).join(""):'<div class="empty">Monthly activity will appear as enquiries are added.';}catch(e){toast(e.message);}
}
function esc(value){return String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
let searchTimer; $("searchInput").addEventListener("input",()=>{clearTimeout(searchTimer);searchTimer=setTimeout(loadLeads,250);}); $("statusFilter").addEventListener("change",loadLeads);
checkSession();
async function loadZohoStatus(){
  $("zohoMessage").textContent="";
  try{
    const s=await api("/api/integrations/zoho/status");
    $("zohoStatus").textContent=s.connected?"Connected":(s.configured?"Not connected":"Setup required");
    $("zohoDetail").textContent=s.connected
      ? "Connected "+(s.connectedAt?fmtDate(s.connectedAt,true):"")+" · Last sync "+(s.lastSyncAt?fmtDate(s.lastSyncAt,true):"Not yet synced")
      : (s.configured?"Ready for the client to authorise Zoho CRM.":"OAuth client credentials still need to be configured by the administrator.");
    $("zohoConnect").disabled=!s.configured||s.connected;
    $("zohoSync").disabled=!s.connected;
    $("zohoDisconnect").disabled=!s.connected;
  }catch(e){$("zohoStatus").textContent="Unavailable";$("zohoDetail").textContent=e.message;}
}
$("zohoRefresh").addEventListener("click",loadZohoStatus);
$("zohoConnect").addEventListener("click",async()=>{
  try{const r=await api("/api/integrations/zoho/connect");location.href=r.authorizationUrl;}
  catch(e){$("zohoMessage").textContent=e.message;}
});
$("zohoSync").addEventListener("click",async()=>{
  $("zohoMessage").textContent="Syncing up to 100 leads…";
  try{const r=await api("/api/integrations/zoho/sync/leads",{method:"POST"});$("zohoMessage").textContent=`Processed ${r.processed}: ${r.synced} synced, ${r.failed} failed.`;loadZohoStatus();}
  catch(e){$("zohoMessage").textContent=e.message;}
});
$("zohoDisconnect").addEventListener("click",async()=>{
  if(!confirm("Disconnect Zoho CRM from FiguredOS?"))return;
  try{await api("/api/integrations/zoho/disconnect",{method:"POST"});toast("Zoho disconnected.");loadZohoStatus();}
  catch(e){$("zohoMessage").textContent=e.message;}
});
