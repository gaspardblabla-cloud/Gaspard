// Swiftalk Final CompleteUI v3
// Adds: DMs, Audio recording, Settings modal, Full menu (Salons/DMs), unread dots

const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

const PORT = process.env.PORT || 3000;
const UPLOADS = path.join(__dirname,'uploads');
if(!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS,{recursive:true});

// --- DB setup
const db = new sqlite3.Database(path.join(__dirname,'swiftalk.db'));
db.serialize(()=>{
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    pseudo TEXT UNIQUE,
    pass TEXT,
    avatar TEXT,
    status TEXT,
    createdAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    type TEXT,       -- 'room' | 'dm'
    name TEXT,
    members TEXT,    -- JSON array of userIds
    createdAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    threadId TEXT,
    authorId TEXT,
    authorPseudo TEXT,
    text TEXT,
    attachment TEXT, -- JSON {url,mime,name}
    createdAt INTEGER,
    edited INTEGER DEFAULT 0,
    deleted INTEGER DEFAULT 0,
    reactions TEXT
  )`);
  // default room
  db.get("SELECT id FROM threads WHERE id='general'", (e,row)=>{
    if(!row){
      db.run("INSERT INTO threads VALUES (?,?,?,?,?)", ['general','room','Général','[]',Date.now()]);
    }
  });
});

function hash(s){ let h=0; for(let i=0;i<s.length;i++) h=(h*31 + s.charCodeAt(i))>>>0; return h.toString(16); }

app.use(cors());
app.use(express.json({limit:'30mb'}));
app.use('/uploads', express.static(UPLOADS));

// --- Upload
const upload = multer({ storage: multer.diskStorage({
  destination: (req,file,cb)=> cb(null, UPLOADS),
  filename: (req,file,cb)=> cb(null, Date.now() + '_' + (file.originalname||'file').replace(/[^a-zA-Z0-9_.-]/g,'_'))
})});
app.post('/api/upload', upload.single('file'), (req,res)=>{
  if(!req.file) return res.status(400).json({error:'no file'});
  res.json({ok:true, url:'/uploads/'+req.file.filename, mime:req.file.mimetype, name:req.file.originalname});
});

// --- Users
app.post('/api/register', (req,res)=>{
  const {pseudo,password} = req.body||{};
  if(!pseudo||!password) return res.status(400).json({error:'need pseudo+password'});
  const id = uuidv4();
  db.run("INSERT INTO users VALUES (?,?,?,?,?,?)",[id,pseudo,hash(password),null,'online',Date.now()], err=>{
    if(err) return res.status(409).json({error:'exists'});
    res.json({ok:true,user:{id,pseudo}});
  });
});
app.post('/api/login', (req,res)=>{
  const {pseudo,password} = req.body||{};
  db.get("SELECT * FROM users WHERE pseudo=?",[pseudo], (err,row)=>{
    if(!row || row.pass !== hash(password)) return res.status(401).json({error:'invalid'});
    res.json({ok:true,user:{id:row.id,pseudo:row.pseudo,avatar:row.avatar,status:row.status}});
  });
});
app.get('/api/users/search', (req,res)=>{
  const q = String(req.query.q||'').toLowerCase();
  db.all("SELECT id,pseudo FROM users WHERE lower(pseudo) LIKE ? ORDER BY pseudo LIMIT 20", ['%'+q+'%'], (e,rows)=> res.json({users:rows||[]}) );
});

// --- Threads
app.get('/api/threads', (req,res)=>{
  db.all("SELECT id,type,name,members,createdAt FROM threads ORDER BY createdAt DESC", [], (e,rows)=> res.json({threads: rows||[]}) );
});
app.post('/api/threads', (req,res)=>{
  const {name, type, members} = req.body||{};
  if(!name) return res.status(400).json({error:'need name'});
  const id = uuidv4();
  db.run("INSERT INTO threads VALUES (?,?,?,?,?)",[id,type||'room',name, JSON.stringify(members||[]), Date.now()], err=>{
    if(err) return res.status(500).json({error:'db'});
    res.json({ok:true, thread:{id,name,type: type||'room',members: members||[]} });
  });
});
app.post('/api/threads/dm', (req,res)=>{
  // members = [meId, otherId]
  const {meId, otherId} = req.body||{};
  if(!meId || !otherId) return res.status(400).json({error:'need members'});
  const id = uuidv4();
  db.get("SELECT id,pseudo FROM users WHERE id=?", [otherId], (e,u)=>{
    const dmName = u ? u.pseudo : 'DM';
    db.run("INSERT INTO threads VALUES (?,?,?,?,?)", [id,'dm',dmName, JSON.stringify([meId, otherId]), Date.now()], err=>{
      if(err) return res.status(500).json({error:'db'});
      res.json({ok:true, thread:{id,name:dmName,type:'dm',members:[meId,otherId]}});
    });
  });
});

// --- Search messages
app.get('/api/search', (req,res)=>{
  const q = String(req.query.q||'').toLowerCase();
  db.all("SELECT * FROM messages WHERE lower(text) LIKE ? ORDER BY createdAt DESC LIMIT 200", ['%'+q+'%'], (e,rows)=> res.json({results: rows||[]}) );
});

// --- Edit/Delete
app.post('/api/msg/edit', (req,res)=>{
  const {msgId, text, userId} = req.body||{};
  db.get("SELECT * FROM messages WHERE id=?", [msgId], (e,row)=>{
    if(!row) return res.status(404).json({error:'not found'});
    if(row.authorId !== userId) return res.status(403).json({error:'not owner'});
    db.run("UPDATE messages SET text=?, edited=1 WHERE id=?", [text, msgId], err=> res.json({ok:true}) );
  });
});
app.post('/api/msg/delete', (req,res)=>{
  const {msgId, userId} = req.body||{};
  db.get("SELECT * FROM messages WHERE id=?", [msgId], (e,row)=>{
    if(!row) return res.status(404).json({error:'not found'});
    if(row.authorId !== userId) return res.status(403).json({error:'not owner'});
    db.run("UPDATE messages SET deleted=1 WHERE id=?", [msgId], err=> res.json({ok:true}) );
  });
});

// --- WS state
const clients = new Map(); // ws -> {userId, threadId, pseudo}
function broadcastThread(threadId, payload){
  for(const [sock, st] of clients.entries()){
    if(st.threadId === threadId && sock.readyState === WebSocket.OPEN){
      try{ sock.send(JSON.stringify(payload)); }catch(e){}
    }
  }
}

// --- WS handler
wss.on('connection', ws => {
  clients.set(ws, {userId:null, threadId:'general', pseudo:null});
  ws.on('message', raw => {
    let msg;
    try{ msg = JSON.parse(raw); }catch(e){ return; }
    const st = clients.get(ws);

    if(msg.type === 'AUTH'){
      st.userId = msg.userId || null;
      st.pseudo = msg.pseudo || null;
      clients.set(ws, st);
      // send threads
      db.all("SELECT id,type,name,members FROM threads ORDER BY createdAt DESC", [], (e,rows)=>{
        ws.send(JSON.stringify({type:'THREADS', threads: rows||[] }));
      });
      return;
    }
    if(msg.type === 'GET_THREADS'){
      db.all("SELECT id,type,name,members FROM threads ORDER BY createdAt DESC", [], (e,rows)=>{
        ws.send(JSON.stringify({type:'THREADS', threads: rows||[] }));
      });
      return;
    }
    if(msg.type === 'JOIN'){
      st.threadId = msg.threadId || 'general';
      clients.set(ws, st);
      db.all("SELECT * FROM messages WHERE threadId=? AND deleted=0 ORDER BY createdAt ASC", [st.threadId], (e,rows)=>{
        ws.send(JSON.stringify({type:'HISTORY', threadId: st.threadId, history: rows||[] }));
      });
      return;
    }
    if(msg.type === 'MESSAGE'){
      const threadId = msg.threadId || st.threadId || 'general';
      const m = {
        id: uuidv4(),
        threadId,
        authorId: st.userId,
        authorPseudo: st.pseudo || 'Anon',
        text: String(msg.text||'').slice(0,2000),
        attachment: msg.attachment ? JSON.stringify(msg.attachment) : null,
        createdAt: Date.now(),
        edited: 0,
        deleted: 0,
        reactions: JSON.stringify({})
      };
      if(!m.text && !m.attachment) return;
      db.run("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)",
        [m.id, m.threadId, m.authorId, m.authorPseudo, m.text, m.attachment, m.createdAt, m.edited, m.deleted, m.reactions],
        err => {
          if(err) return;
          broadcastThread(m.threadId, {type:'MESSAGE', message: m});
        }
      );
      return;
    }
    if(msg.type === 'REACTION'){
      db.get("SELECT * FROM messages WHERE id=?", [msg.msgId], (e,row)=>{
        if(!row) return;
        let reactions = {};
        try{ reactions = JSON.parse(row.reactions || '{}'); }catch(e){ reactions = {}; }
        reactions[msg.reaction] = (reactions[msg.reaction]||0)+1;
        db.run("UPDATE messages SET reactions=? WHERE id=?", [JSON.stringify(reactions), msg.msgId], err=>{
          broadcastThread(row.threadId, {type:'REACTION', msgId: msg.msgId, reactions});
        });
      });
      return;
    }
  });
  ws.on('close', ()=> clients.delete(ws));
});

// --- HTML shell and UI (JS only)
app.get('/', (req,res)=>{
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swiftalk</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
});

app.get('/app.js', (req,res)=>{
  res.type('application/javascript').send(`(function(){
// ===== Styles (no external CSS) =====
var style=document.createElement('style');
style.textContent = \`
:root{--bg:#0b1025;--panel:#0f1634;--panel2:#0b1130;--ink:#eaf0ff;--inkdim:#9fb0dc;--border:rgba(255,255,255,.08);--accent:#3b82f6;--me:#0b93f6;--you:#2f3357;--red:#ff4d4f}
:root[data-theme=light]{--bg:#f7f9ff;--panel:#ffffff;--panel2:#eef2ff;--ink:#0b1030;--inkdim:#536084;--border:rgba(0,0,0,.08);--accent:#235dff;--me:#007aff;--you:#e7ecff}
html,body{height:100%}body{margin:0;background:var(--bg);color:var(--ink);font:15px -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
#app{display:flex;height:100vh;overflow:hidden}
.sidebar{width:320px;max-width:85vw;background:linear-gradient(180deg,var(--panel),var(--panel2));border-right:1px solid var(--border);transform:translateX(0);transition:transform .2s ease;display:flex;flex-direction:column;z-index:6}
.sidebar.hidden{transform:translateX(-101%)}
.sb-head{display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border)}
.tabs{display:flex;gap:6px}
.tab{padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:rgba(255,255,255,.04);cursor:pointer}
.tab.active{outline:2px solid var(--accent)}
.list{list-style:none;margin:0;padding:6px 8px;overflow:auto;flex:1}
.item{position:relative;display:flex;gap:10px;align-items:center;padding:10px;border-top:1px solid var(--border);cursor:pointer;border-radius:10px}
.item:hover{background:rgba(255,255,255,.04)}
.dot{position:absolute;right:10px;top:50%;width:9px;height:9px;border-radius:50%;background:var(--red);display:none}
.menu-actions{padding:10px;border-top:1px solid var(--border);display:grid;gap:8px}
.btn{padding:10px;border:1px solid var(--border);border-radius:10px;background:rgba(255,255,255,.05);color:var(--ink);cursor:pointer;text-align:left}
.chat{flex:1;display:flex;flex-direction:column;position:relative}
.topbar{display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border);background:linear-gradient(180deg,var(--panel),var(--panel2));position:relative;z-index:5}
.burger{border:1px solid var(--border);background:rgba(255,255,255,.04);border-radius:8px;padding:8px 10px;cursor:pointer;position:relative}
.burger .notif{display:none;position:absolute;top:2px;right:2px;width:8px;height:8px;background:var(--red);border-radius:50%}
.messages{flex:1;overflow:auto;padding:16px;display:flex;flex-direction:column;gap:10px;background:linear-gradient(180deg,transparent,rgba(0,0,0,.05))}
.msg{max-width:72%;padding:10px 14px;border-radius:16px;word-wrap:break-word;position:relative}
.msg.me{align-self:flex-end;background:var(--me);color:#fff}
.msg.you{align-self:flex-start;background:var(--you);color:#fff}
.meta{font-size:11px;opacity:.7;margin-top:6px}
.composer{display:flex;gap:8px;align-items:center;padding:10px;border-top:1px solid var(--border);background:linear-gradient(180deg,var(--panel),var(--panel2))}
.input{flex:1;padding:10px 14px;border-radius:20px;border:1px solid var(--border);background:transparent;color:inherit}
.ghost{background:rgba(255,255,255,.06);border:1px solid var(--border);border-radius:12px;padding:10px 12px;color:var(--ink);cursor:pointer}
.primary{background:linear-gradient(180deg,#5aa0ff,#3b82f6);color:white;border:none;border-radius:12px;padding:10px 14px;font-weight:900;cursor:pointer}
.overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:5}
.overlay.show{display:block}
.phone .sidebar{position:fixed;height:100vh;transform:translateX(-101%)}
.phone .sidebar.open{transform:translateX(0)}
\`; document.head.appendChild(style);

// ===== Build layout =====
var root=document.getElementById('root'); var app=document.createElement('div'); app.id='app'; root.appendChild(app);

// Sidebar (menu)
var sidebar=document.createElement('aside'); sidebar.className='sidebar'; app.appendChild(sidebar);
var sbHead=document.createElement('div'); sbHead.className='sb-head'; sidebar.appendChild(sbHead);
var brand=document.createElement('div'); brand.innerHTML='<strong>Swiftalk</strong>'; sbHead.appendChild(brand);

var tabs=document.createElement('div'); tabs.className='tabs'; sbHead.appendChild(tabs);
function mkTab(id,txt){ var b=document.createElement('button'); b.className='tab'; b.id=id; b.textContent=txt; return b; }
var tabRooms=mkTab('tabRooms','Salons'); var tabDMs=mkTab('tabDMs','DMs'); tabs.appendChild(tabRooms); tabs.appendChild(tabDMs);

var listRooms=document.createElement('ul'); listRooms.className='list'; sidebar.appendChild(listRooms);
var listDMs=document.createElement('ul'); listDMs.className='list'; listDMs.style.display='none'; sidebar.appendChild(listDMs);

var actions=document.createElement('div'); actions.className='menu-actions'; sidebar.appendChild(actions);
function mkBtn(txt,id){ var b=document.createElement('button'); b.className='btn'; b.id=id; b.textContent=txt; return b; }
var btnNewRoom=mkBtn('Nouveau salon','btnNewRoom'); var btnNewDM=mkBtn('Nouveau DM','btnNewDM'); var btnTheme=mkBtn('Clair/Sombre','btnTheme'); var btnLogout=mkBtn('Déconnexion','btnLogout');
actions.appendChild(btnNewRoom); actions.appendChild(btnNewDM); actions.appendChild(btnTheme); actions.appendChild(btnLogout);

// Chat
var chat=document.createElement('main'); chat.className='chat'; app.appendChild(chat);
var top=document.createElement('div'); top.className='topbar'; chat.appendChild(top);
var burger=document.createElement('button'); burger.className='burger'; burger.innerHTML='☰<span class="notif" id="burgerDot"></span>'; top.appendChild(burger);
var title=document.createElement('div'); title.id='chatTitle'; title.textContent='—'; top.appendChild(title);
var btnSettings=document.createElement('button'); btnSettings.className='ghost'; btnSettings.textContent='Réglages'; top.appendChild(btnSettings);

var messages=document.createElement('section'); messages.className='messages'; messages.id='messages'; chat.appendChild(messages);

var composer=document.createElement('footer'); composer.className='composer'; chat.appendChild(composer);
var attachInput=document.createElement('input'); attachInput.type='file'; attachInput.accept='image/*,video/*,audio/*,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document'; attachInput.style.display='none'; composer.appendChild(attachInput);
var camInput=document.createElement('input'); camInput.type='file'; camInput.accept='image/*,video/*'; camInput.setAttribute('capture','environment'); camInput.style.display='none'; composer.appendChild(camInput);

function smallBtn(id,txt){ var b=document.createElement('button'); b.className='ghost'; b.id=id; b.textContent=txt; return b; }
var attachBtn=smallBtn('attachBtn','📎'); var camBtn=smallBtn('camBtn','📷'); var micBtn=smallBtn('micBtn','🎤');
var input=document.createElement('input'); input.className='input'; input.id='msgInput'; input.placeholder='Message…';
var sendBtn=document.createElement('button'); sendBtn.className='primary'; sendBtn.textContent='Envoyer';
composer.appendChild(attachBtn); composer.appendChild(camBtn); composer.appendChild(micBtn); composer.appendChild(input); composer.appendChild(sendBtn);

// Overlay + Settings modal
var overlay=document.createElement('div'); overlay.className='overlay'; document.body.appendChild(overlay);
var modal=document.createElement('div'); modal.style.cssText='display:none;position:fixed;inset:0;z-index:8;align-items:center;justify-content:center';
var card=document.createElement('div'); card.style.cssText='width:min(520px,92vw);background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--border);border-radius:16px;padding:16px;color:var(--ink)';
var head=document.createElement('div'); head.style.cssText='display:flex;justify-content:space-between;align-items:center;font-weight:900;margin-bottom:10px'; head.textContent='Réglages';
var close=document.createElement('button'); close.className='ghost'; close.textContent='Fermer'; head.appendChild(close);
var phoneLabel=document.createElement('label'); phoneLabel.style.display='block'; var phoneChk=document.createElement('input'); phoneChk.type='checkbox'; phoneLabel.appendChild(phoneChk); phoneLabel.appendChild(document.createTextNode(' Mode spécial téléphone'));
var themeLabel=document.createElement('label'); themeLabel.style.display='block'; var themeChk=document.createElement('input'); themeChk.type='checkbox'; themeLabel.appendChild(themeChk); themeLabel.appendChild(document.createTextNode(' Thème clair'));
card.appendChild(head); card.appendChild(phoneLabel); card.appendChild(themeLabel); modal.appendChild(card); document.body.appendChild(modal);

// Settings handlers
btnSettings.onclick=function(){ modal.style.display='flex'; phoneChk.checked=document.body.classList.contains('phone'); themeChk.checked=(document.documentElement.getAttribute('data-theme')==='light'); };
close.onclick=function(){ modal.style.display='none'; };
phoneChk.onchange=function(){ if(phoneChk.checked) document.body.classList.add('phone'); else document.body.classList.remove('phone'); };
themeChk.onchange=function(){ if(themeChk.checked){ document.documentElement.setAttribute('data-theme','light'); localStorage.setItem('swiftalk.theme','light'); } else { document.documentElement.removeAttribute('data-theme'); localStorage.setItem('swiftalk.theme','dark'); } };
// restore theme
if(localStorage.getItem('swiftalk.theme')==='light'){ document.documentElement.setAttribute('data-theme','light'); }

// Menu toggle (burger)
function openMenu(){ if(document.body.classList.contains('phone')) sidebar.classList.remove('hidden'), sidebar.classList.add('open'), overlay.classList.add('show'); }
function closeMenu(){ if(document.body.classList.contains('phone')) sidebar.classList.add('hidden'), sidebar.classList.remove('open'), overlay.classList.remove('show'); }
burger.onclick=function(){ if(document.body.classList.contains('phone')){ if(sidebar.classList.contains('open')) closeMenu(); else openMenu(); } };
overlay.onclick=closeMenu;

// Tabs behavior
function showRooms(){ listRooms.style.display='block'; listDMs.style.display='none'; tabRooms.classList.add('active'); tabDMs.classList.remove('active'); }
function showDMs(){ listRooms.style.display='none'; listDMs.style.display='block'; tabDMs.classList.add('active'); tabRooms.classList.remove('active'); }
tabRooms.onclick=showRooms; tabDMs.onclick=showDMs; showRooms();

// State
var user=null, ws=null, current='general', threads={}, unread={};

function renderItem(t){
  var li=document.createElement('li'); li.className='item'; li.id='thread-'+t.id;
  li.innerHTML='<div style="width:36px;height:36px;border-radius:10px;background:rgba(255,255,255,.06);display:grid;place-items:center;font-weight:800">'+(t.name?t.name[0].toUpperCase():'#')+'</div><div><div style="font-weight:800">'+(t.name||'Sans nom')+'</div><div style="opacity:.7;font-size:12px">'+(t.type||'room')+'</div></div><span class="dot" id="dot-'+t.id+'"></span>';
  li.onclick=function(){ join(t.id); if(document.body.classList.contains('phone')) closeMenu(); };
  return li;
}
function renderThreads(list){
  listRooms.innerHTML=''; listDMs.innerHTML='';
  list.forEach(t=>{ threads[t.id]=t; var el=renderItem(t); if(t.type==='dm') listDMs.appendChild(el); else listRooms.appendChild(el); });
}
function renderMessage(m){
  if(m.deleted) return;
  var d=document.createElement('div'); d.className='msg '+(user && m.authorId===user.id ? 'me':'you'); d.id='msg-'+m.id;
  var who=document.createElement('div'); who.style.fontWeight='800'; who.textContent=m.authorPseudo||'•'; d.appendChild(who);
  if(m.text){ var tx=document.createElement('div'); tx.textContent=m.text; d.appendChild(tx); }
  if(m.attachment){ try{ var att=(typeof m.attachment==='string')?JSON.parse(m.attachment):m.attachment; if(att&&att.url){ if(att.mime.startsWith('image/')){ var img=document.createElement('img'); img.src=att.url; img.style.maxWidth='280px'; d.appendChild(img);} else if(att.mime.startsWith('video/')){ var v=document.createElement('video'); v.controls=true; v.src=att.url; v.style.maxWidth='300px'; d.appendChild(v);} else if(att.mime.startsWith('audio/')){ var a=document.createElement('audio'); a.controls=true; a.src=att.url; d.appendChild(a);} else { var link=document.createElement('a'); link.href=att.url; link.textContent=att.name||att.url; d.appendChild(link);} } }catch(e){} }
  var meta=document.createElement('div'); meta.className='meta'; meta.textContent=new Date(m.createdAt).toLocaleTimeString(); d.appendChild(meta);
  // reactions
  var bar=document.createElement('div'); bar.style.marginTop='6px'; ['❤️','👍','😂','😮'].forEach(r=>{ var b=document.createElement('button'); b.className='ghost'; b.textContent=r; b.style.marginRight='4px'; b.onclick=function(ev){ ev.stopPropagation(); ws && ws.send(JSON.stringify({type:'REACTION', msgId:m.id, reaction:r})); }; bar.appendChild(b); }); d.appendChild(bar);
  messages.appendChild(d); messages.scrollTop=messages.scrollHeight;
}
function join(id){
  current=id; title.textContent=(threads[id]&&threads[id].name)||id; messages.innerHTML='';
  ws && ws.send(JSON.stringify({type:'JOIN', threadId:id}));
  unread[id]=0; var dot=document.getElementById('dot-'+id); if(dot) dot.style.display='none';
}
async function uploadFile(file){ var fd=new FormData(); fd.append('file', file); var r=await fetch('/api/upload',{method:'POST', body:fd}).then(r=>r.json()); return r.ok?{url:r.url,mime:r.mime,name:r.name}:null; }

attachBtn.onclick=function(){ attachInput.click(); };
camBtn.onclick=function(){ camInput.click(); };

attachInput.onchange = async function(){ if(this.files[0]){ var up=await uploadFile(this.files[0]); if(up && ws) ws.send(JSON.stringify({type:'MESSAGE', threadId:current, text:'', attachment:up})); this.value=''; } };
camInput.onchange = async function(){ if(this.files[0]){ var up=await uploadFile(this.files[0]); if(up && ws) ws.send(JSON.stringify({type:'MESSAGE', threadId:current, text:'', attachment:up})); this.value=''; } };

// Audio recording
var recording=false, mediaRecorder=null, chunks=[];
micBtn.onclick = async function(){
  try{
    if(!recording){
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      mediaRecorder = new MediaRecorder(stream);
      chunks = [];
      mediaRecorder.ondataavailable = e => { if(e.data.size) chunks.push(e.data); };
      mediaRecorder.onstop = async () => {
        const blob = new Blob(chunks, {type:'audio/webm'});
        const file = new File([blob], 'vocal.webm', {type:'audio/webm'});
        const up = await uploadFile(file);
        if(up && ws) ws.send(JSON.stringify({type:'MESSAGE', threadId:current, text:'', attachment:up}));
      };
      mediaRecorder.start();
      recording=true; micBtn.textContent='■';
    } else {
      mediaRecorder.stop();
      recording=false; micBtn.textContent='🎤';
    }
  }catch(e){ alert('Audio non autorisé'); }
};

sendBtn.onclick=function(){ var text=input.value.trim(); if(!text) return; if(ws) ws.send(JSON.stringify({type:'MESSAGE', threadId:current, text:text})); input.value=''; };

btnNewRoom.onclick = async function(){ var name=prompt('Nom du salon ?'); if(!name) return; var r=await fetch('/api/threads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,type:'room'})}).then(r=>r.json()); if(r.ok){ ws && ws.send(JSON.stringify({type:'GET_THREADS'})); }};
btnNewDM.onclick = async function(){ var who=prompt('Pseudo du destinataire ?'); if(!who) return; var u=await fetch('/api/users/search?q='+encodeURIComponent(who)).then(r=>r.json()); if(u.users && u.users[0]){ var otherId=u.users[0].id; var r=await fetch('/api/threads/dm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({meId:user.id,otherId})}).then(r=>r.json()); if(r.ok){ ws && ws.send(JSON.stringify({type:'GET_THREADS'})); } } else alert('Utilisateur introuvable'); };
btnTheme.onclick=function(){ var cur=document.documentElement.getAttribute('data-theme'); if(cur==='light'){ document.documentElement.removeAttribute('data-theme'); localStorage.setItem('swiftalk.theme','dark'); } else { document.documentElement.setAttribute('data-theme','light'); localStorage.setItem('swiftalk.theme','light'); } };
btnLogout.onclick=function(){ location.reload(); };

// Auth then WebSocket
async function start(){
  var login = confirm('OK = Connexion, Annuler = Création'); var pseudo = prompt('Pseudo ?'); if(!pseudo) return start(); var pass = prompt('Mot de passe ?'); if(!pass) return start();
  if(login){
    var r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pseudo,password:pass})}).then(r=>r.json());
    if(!r.ok){ alert(r.error||'Erreur'); return start(); } user = r.user;
  } else {
    var r2 = await fetch('/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pseudo,password:pass})}).then(r=>r.json());
    if(!r2.ok){ alert(r2.error||'Erreur'); return start(); } user = r2.user;
  }
  // Connect WS
  ws = new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  ws.onopen = function(){ ws.send(JSON.stringify({type:'AUTH', userId:user.id, pseudo:user.pseudo})); join('general'); };
  ws.onmessage = function(e){
    var msg = JSON.parse(e.data);
    if(msg.type==='THREADS'){ renderThreads(msg.threads||[]); }
    if(msg.type==='HISTORY'){ messages.innerHTML=''; (msg.history||[]).forEach(renderMessage); }
    if(msg.type==='MESSAGE'){ if(msg.message.threadId===current){ renderMessage(msg.message); } else { unread[msg.message.threadId]=(unread[msg.message.threadId]||0)+1; var dot=document.getElementById('dot-'+msg.message.threadId); if(dot) dot.style.display='block'; document.getElementById('burgerDot').style.display='block'; } }
    if(msg.type==='REACTION'){ /* could refresh single message; keep simple */ }
  };
}
start();

})();`);
});

// --- start
server.listen(PORT, ()=> console.log('Swiftalk Final CompleteUI v3 running at http://localhost:'+PORT) );
