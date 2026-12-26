const $ = id => document.getElementById(id);
let leadsCache=[], currentUser=null, searchTimer;
async function api(url,options={}) {
  const r=await fetch(url,{...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(d.error||"Request failed");
  return d;
}
function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function toast(m){$("toast").textContent=m;$("toast").classList.add("show");setTimeout(()=>$("toast").classList.remove("show"),2600);}
function fmt(v,time=false){if(!v)return "—";return new Date(v).toLocaleString("en-IN",{day:"numeric",month:"short",...(time?{hour:"2-digit",minute:"2-digit"}:{})});}
const stages=["new","contacted","qualified","follow-up","counselling","enrolled","lost"];
const label=s=>({"new":"New","contacted":"Contacted","qualified":"Qualified","follow-up":"Follow-up","counselling":"Counselling","enrolled":"Enrolled","lost":"Lost"}[s]||s);
function showApp(){
  $("loginView").classList.add("hidden");$("appView").classList.remove("hidden");
  $("today").textContent=new Date().toLocaleDateString("en-IN",{weekday:"short",day:"numeric",month:"short",year:"numeric"});
  const admin=currentUser?.role==="admin", manager=["admin","manager"].includes(currentUser?.role);
  document.querySelectorAll("[data-role]").forEach(el=>el.classList.toggle("hidden",!el.dataset.role.split(",").includes(currentUser?.role)));
  $("userLabel").textContent=currentUser?.name||"Workspace user";
  go("dashboard");
}
async function checkSession(){
 try{
  const me=await api("/api/me");
  if(me.authenticated){currentUser=me;showApp();}
  else {const st=await api("/api/setup/status");if(st.needsSetup)$("setupPanel").classList.remove("hidden");}
 }catch(e){$("loginError").textContent=e.message;}
}
$("loginForm").addEventListener("submit",async e=>{e.preventDefault();$("loginError").textContent="";try{await api("/api/login",{method:"POST",body:JSON.stringify({email:$("email").value,password:$("password").value})});currentUser=await api("/api/me");showApp();}catch(x){$("loginError").textContent=x.message;}});
$("setupForm").addEventListener("submit",async e=>{e.preventDefault();$("setupError").textContent="";try{await api("/api/setup",{method:"POST",body:JSON.stringify({full_name:$("setupName").value,email:$("setupEmail").value,password:$("setupPassword").value,setup_token:$("setupToken").value})});currentUser=await api("/api/me");showApp();}catch(x){$("setupError").textContent=x.message;}});
$("logoutBtn").addEventListener("click",async()=>{await api("/api/logout",{method:"POST"});location.reload();});
function go(page){
 const pages=["dashboard","leads","followups","counselling","reports","team","integrations"];
 pages.forEach(p=>$(p+"Page")?.classList.toggle("hidden",p!==page));
 document.querySelectorAll(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.page===page));
 const names={dashboard:"Overview",leads:"Enquiries",followups:"Follow-ups",counselling:"Counselling",reports:"Reports",team:"Team",integrations:"Integrations"};
 $("pageTitle").textContent=names[page];$("crumb").textContent=names[page].toUpperCase();
 ({dashboard:loadDashboard,leads:loadLeads,followups:loadFollowups,counselling:loadCounselling,reports:loadReports,team:loadTeam,integrations:loadIntegrations}[page]||(()=>{}))();
}
document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>go(b.dataset.page)));
document.querySelectorAll("[data-goto]").forEach(b=>b.addEventListener("click",()=>go(b.dataset.goto)));
async function loadTeamOptions(){
 if(!["admin","manager"].includes(currentUser?.role)) return;
 try{const users=await api("/api/team/options");$("assignedToSelect").innerHTML='<option value="">Unassigned</option>'+users.map(u=>'<option value="'+u.id+'">'+esc(u.full_name)+' · '+esc(u.role)+'</option>').join("");}catch(e){toast(e.message);}
}
function openModal(){$("leadForm").reset();$("formError").textContent="";$("leadModal").classList.remove("hidden");loadTeamOptions();}
function closeModal(){$("leadModal").classList.add("hidden");}
$("addLeadTop").addEventListener("click",openModal);$("addLeadBtn").addEventListener("click",openModal);
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",closeModal));
$("leadForm").addEventListener("submit",async e=>{
 e.preventDefault();const b=Object.fromEntries(new FormData(e.target).entries());b.email_opt_in=e.target.elements.email_opt_in.checked;b.whatsapp_opt_in=e.target.elements.whatsapp_opt_in.checked;b.next_follow_up=b.next_follow_up?new Date(b.next_follow_up).toISOString():null;
 try{await api("/api/leads",{method:"POST",body:JSON.stringify(b)});closeModal();toast("Enquiry saved.");loadDashboard();if(!$("leadsPage").classList.contains("hidden"))loadLeads();}catch(x){$("formError").textContent=x.message;}
});
async function loadDashboard(){
 try{const d=await api("/api/dashboard"),t=d.totals;$("statTotal").textContent=t.total;$("statNew").textContent=t.new_this_month;$("statActive").textContent=t.active;$("statOverdue").textContent=t.overdue;$("navLeadCount").textContent=t.total;
 const counts=Object.fromEntries(d.statuses.map(x=>[x.status,x.count])),max=Math.max(1,...Object.values(counts));
 $("pipelineBars").innerHTML=stages.map(s=>`<div class="bar-row"><span>${label(s)}</span><div class="bar-track"><div class="bar-fill" style="width:${(counts[s]||0)/max*100}%"></div></div><strong>${counts[s]||0}</strong></div>`).join("");
 $("upcomingList").innerHTML=d.upcoming.length?d.upcoming.map(x=>`<div class="compact-item"><div class="date-tile">${fmt(x.next_follow_up)}</div><div><strong>${esc(x.full_name)}</strong><small>${esc(x.program||"Enquiry")} · ${label(x.status)}</small></div></div>`).join(""):'<div class="empty">No follow-ups scheduled.</div>';
 $("recentList").innerHTML=d.recent.length?d.recent.map(x=>`<div class="recent-row"><div><strong>${esc(x.full_name)}</strong><small>Updated ${fmt(x.created_at)}</small></div><span class="badge-stage">${label(x.status)}</span></div>`).join(""):'<div class="empty">New enquiries will appear here.</div>';
 }catch(e){toast(e.message);}
}
async function loadLeads(){
 try{const q=encodeURIComponent($("searchInput").value||""),st=encodeURIComponent($("statusFilter").value||"all");leadsCache=await api("/api/leads?q="+q+"&status="+st);$("navLeadCount").textContent=leadsCache.length;
 $("leadsTable").innerHTML=leadsCache.length?leadsCache.map(l=>`<tr><td><strong>${esc(l.full_name)}</strong><small>${esc(l.email||l.phone||"No contact")}</small></td><td>${esc(l.program||"—")}</td><td><span class="badge-stage">${label(l.status)}</span></td><td><span class="score">${l.score}/100</span></td><td>${fmt(l.next_follow_up,true)}</td><td><button class="row-action" data-edit="${l.id}">Update</button></td></tr>`).join(""):'<tr><td colspan="6" class="empty">No matching enquiries.</td></tr>';
 document.querySelectorAll("[data-edit]").forEach(b=>b.addEventListener("click",()=>quickUpdate(b.dataset.edit)));
 }catch(e){toast(e.message);}
}
async function quickUpdate(id){const l=leadsCache.find(x=>String(x.id)===String(id));if(!l)return;const s=prompt("New stage: "+stages.join(", "),l.status);if(s===null)return;if(!stages.includes(s.trim()))return toast("Invalid stage.");try{await api("/api/leads/"+id,{method:"PATCH",body:JSON.stringify({status:s.trim()})});toast("Stage updated.");loadLeads();}catch(e){toast(e.message);}}
async function loadFollowups(){
 try{
  const [leads,jobs]=await Promise.all([api("/api/leads"),api("/api/followup-jobs")]);
  const scheduled=leads.filter(x=>x.next_follow_up&&!["enrolled","lost"].includes(x.status)).sort((x,y)=>new Date(x.next_follow_up)-new Date(y.next_follow_up));
  const scheduledHtml=scheduled.map(x=>{const d=new Date(x.next_follow_up);return `<div class="followup-row"><div class="followup-date"><div>${d.toLocaleDateString("en-IN",{month:"short"}).toUpperCase()}<span>${d.getDate()}</span></div></div><div class="followup-info"><strong>${esc(x.full_name)} · Next action</strong><p>${esc(x.program||"Enquiry")} · ${esc(x.phone||x.email||"No contact")} · ${d.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"})}</p></div><span class="followup-state">${d<Date.now()?"OVERDUE":"UPCOMING"}</span></div>`;}).join("");
  const jobsHtml=jobs.map(j=>`<div class="followup-row"><div class="followup-info"><strong>${esc(j.full_name)} · ${esc(j.channel.toUpperCase())}</strong><p>${fmt(j.scheduled_at,true)} · ${esc(j.message)}</p><small>Status: ${esc(j.status)} ${j.status==="pending"?`<button class="row-action" data-cancel="${j.id}">Cancel</button>`:""}</small></div></div>`).join("");
  $("followupList").innerHTML=scheduledHtml+jobsHtml||'<div class="empty">No follow-ups scheduled or queued.</div>';
  document.querySelectorAll("[data-cancel]").forEach(b=>b.addEventListener("click",async()=>{try{await api("/api/followup-jobs/"+b.dataset.cancel,{method:"PATCH",body:JSON.stringify({status:"cancelled"})});loadFollowups();}catch(e){toast(e.message);}}));
 }catch(e){toast(e.message);}
}
async function loadCounselling(){
 try{
  const rows=await api("/api/counselling");
  $("counsellingList").innerHTML=rows.length?rows.map(x=>`<div class="followup-row"><div class="followup-info"><strong>${esc(x.full_name)} — ${esc(x.title)}</strong><p>${fmt(x.starts_at,true)} to ${fmt(x.ends_at,true)} · ${esc(x.counsellor_name||"Unassigned")}</p>${x.meeting_url?`<a href="${esc(x.meeting_url)}" target="_blank" rel="noopener">Open meeting link</a>`:""}<p>Status: ${esc(x.status)} ${x.status==="scheduled"?`<button class="row-action" data-session="${x.id}" data-status="completed">Complete</button> <button class="row-action" data-session="${x.id}" data-status="no_show">No-show</button> <button class="row-action" data-session="${x.id}" data-status="cancelled">Cancel</button>`:""}</p></div></div>`).join(""):'<div class="empty">No counselling sessions scheduled.</div>';
  document.querySelectorAll("[data-session]").forEach(b=>b.addEventListener("click",async()=>{try{await api("/api/counselling/"+b.dataset.session,{method:"PATCH",body:JSON.stringify({status:b.dataset.status})});toast("Session updated.");loadCounselling();}catch(e){toast(e.message);}}));
 }catch(e){toast(e.message);}
}
async function loadReports(){
 try{const d=await api("/api/reports");$("reportSummary").innerHTML=`<div class="stats-grid"><article class="stat-card"><span class="stat-label">Total enquiries</span><strong>${d.conversion.total}</strong></article><article class="stat-card"><span class="stat-label">Enrolled</span><strong>${d.conversion.enrolled}</strong></article><article class="stat-card"><span class="stat-label">Conversion</span><strong>${d.conversion.conversion_rate}%</strong></article></div>`;
 $("reportStages").innerHTML=d.funnel.map(x=>`<div class="bar-row"><span>${label(x.status)}</span><strong>${x.count}</strong></div>`).join("")||"No data yet";
 $("reportSources").innerHTML=d.sources.map(x=>`<div class="compact-item"><strong>${esc(x.source)}</strong><span>${x.count}</span></div>`).join("")||"No source data";
 }catch(e){toast(e.message);}
}
async function loadTeam(){
 try{const rows=await api("/api/team");$("teamList").innerHTML=rows.map(x=>`<div class="followup-row"><div class="followup-info"><strong>${esc(x.full_name)}</strong><p>${esc(x.email)} · ${esc(x.role)} · ${x.active?"Active":"Inactive"}</p></div></div>`).join("")||'<div class="empty">No team members yet.</div>';}catch(e){toast(e.message);}
}
async function loadIntegrations(){
 try{const d=await api("/api/integrations");const names={email:"Business email",whatsapp:"WhatsApp Business",google_calendar:"Google Calendar",zoho:"Zoho CRM (deferred)"};$("integrationList").innerHTML=`<div class="compact-item"><strong>Scheduled delivery worker</strong><span class="badge-stage">${d.automationEnabled?"Enabled":"Disabled by default"}</span></div>`+d.connections.map(x=>`<div class="followup-row"><div class="followup-info"><strong>${names[x.provider]||x.provider}</strong><p>Status: ${esc(x.status)} · ${esc(x.account_label||"No account connected")}</p><small>${x.last_sync_at?"Last sync "+fmt(x.last_sync_at,true):"Not synced"} ${x.last_error? " · "+esc(x.last_error):""}</small></div><span class="badge-stage">${d.configured[x.provider]?"Credentials configured":"Awaiting client connection"}</span></div>`).join("");}catch(e){toast(e.message);}
}
$("createCounsellingBtn").addEventListener("click",async()=>{
 try{const leads=await api("/api/leads");if(!leads.length)return toast("Add an enquiry first.");const id=prompt("Enter lead ID. Available: "+leads.slice(0,12).map(x=>x.id+" "+x.full_name).join(" | "));if(!id)return;const start=prompt("Start date/time (ISO format, e.g. 2027-01-04T10:00:00+05:30)");if(!start)return;const end=prompt("End date/time (ISO format)");if(!end)return;await api("/api/counselling",{method:"POST",body:JSON.stringify({lead_id:Number(id),starts_at:start,ends_at:end})});toast("Counselling session created.");loadCounselling();}catch(e){toast(e.message);}
});
$("createTeamBtn").addEventListener("click",async()=>{
 const full_name=prompt("Team member full name");if(!full_name)return;const email=prompt("Business email");if(!email)return;const role=prompt("Role: manager or counsellor","counsellor");if(!role)return;const password=prompt("Temporary password (minimum 12 characters)");if(!password)return;
 try{await api("/api/team",{method:"POST",body:JSON.stringify({full_name,email,role,password})});toast("Team member created.");loadTeam();}catch(e){toast(e.message);}
});
$("createFollowupBtn").addEventListener("click",async()=>{
 try{const leads=await api("/api/leads");if(!leads.length)return toast("Add an enquiry first.");const lead_id=Number(prompt("Lead ID: "+leads.slice(0,12).map(x=>x.id+" "+x.full_name).join(" | ")));if(!lead_id)return;const channel=prompt("Channel: internal, email, whatsapp","internal");if(!channel)return;const scheduled_at=prompt("Schedule date/time in ISO format");if(!scheduled_at)return;const message=prompt("Follow-up message");if(!message)return;await api("/api/followups",{method:"POST",body:JSON.stringify({lead_id,channel,scheduled_at,message})});toast("Follow-up queued.");loadFollowups();}catch(e){toast(e.message);}
});
$("searchInput").addEventListener("input",()=>{clearTimeout(searchTimer);searchTimer=setTimeout(loadLeads,250);});$("statusFilter").addEventListener("change",loadLeads);
$("connectCalendarBtn").addEventListener("click",()=>{location.href="/api/integrations/google/start";});
const calendarResult=new URLSearchParams(location.search).get("calendar");
if(calendarResult==="connected")toast("Google Calendar connected.");else if(calendarResult)toast("Google Calendar connection needs attention.");
checkSession();
