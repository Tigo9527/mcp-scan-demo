/** Admin AI 对话与限时任务链接。任务数据直接写入现有 Sequelize 数据库。 */
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { Op } from 'sequelize';
import { AgentModel, AgentTaskModel, AgentAutomationModel, AgentTemplateModel, dbEnabled } from '../db.js';
import { config, getAdminToken, isLocalBaseUrl } from '../config.js';
import { isAdminRequest } from './admin.js';
import { appPath, authenticateWebUserRequest, deriveBase, requireSameOrigin, wrap } from './http.js';
import * as userStore from '../auth/store.js';
import { esc, page } from './layout.js';
import { publishAgentTask } from '../agent-websocket.js';

const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REPORT = 50_000;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;
const ATTACHMENT_DIR = path.resolve(config.dataDir, 'agent-attachments');
const reportAttempts = new Map<string, { count: number; until: number }>();
type AutomationState = 'off' | 'starting' | 'on' | 'stopping';

async function automationFor(agentId: string): Promise<{ state: AutomationState; controlTaskId: string | null; taskSince: string | null }> {
  const record = await AgentAutomationModel.findByPk(agentId);
  return record ? { state: record.get('state') as AutomationState, controlTaskId: record.get('controlTaskId') as string | null, taskSince: record.get('taskSince') as string | null } : { state: 'off', controlTaskId: null, taskSince: null };
}

function taskKey(): Buffer {
  // 公网环境必须配置 ADMIN_TOKEN；把它纳入派生材料，避免 JWT_SECRET 遗留默认值时
  // 任务链接签名只依赖公开的开发密钥。管理员令牌轮换后，旧任务链接随之失效。
  return Buffer.from(hkdfSync('sha256', `${config.jwtSecret}\0${getAdminToken()}`, Buffer.alloc(0), 'mcp-demo-agent-task-v1', 32));
}

function adminOnly(req: Request, res: Response, next: NextFunction): void {
  if (isAdminRequest(req)) { next(); return; }
  // 页面请求缺少/失效的 Admin Cookie 时回到登录页，避免浏览器直接看到 JSON。
  // API 请求仍保持 403 JSON，便于脚本明确处理权限失败。
  if (req.method === 'GET' && req.path.startsWith('/admin/agents') && String(req.headers.accept ?? '').toLowerCase().includes('text/html')) {
    res.redirect(302, appPath('/admin/login'));
    return;
  }
  res.status(403).json({ error: 'Admin 权限不足' });
}

function requireDb(_req: Request, res: Response, next: NextFunction): void {
  if (!dbEnabled()) { res.status(503).json({ error: '数据库未启用，无法保存 Agent 任务' }); return; }
  next();
}

function tokenFor(id: string, expiresAt: string): string {
  const expiry = String(Date.parse(expiresAt));
  const payload = `${id}.${expiry}`;
  const sig = createHmac('sha256', taskKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function pollTokenFor(agentId: string): string {
  return createHmac('sha256', taskKey()).update(`poll.${agentId}`).digest('base64url');
}

export function pollTokenMatchesValue(supplied: string, agentId: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(supplied)) return false;
  const expected = Buffer.from(pollTokenFor(agentId));
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function pollTokenMatches(req: Request, agentId: string): boolean {
  return pollTokenMatchesValue(String(req.headers['x-agent-token'] || ''), agentId);
}

function tokenParts(token: string): { id: string; expiresAt: string } | null {
  const match = /^([0-9a-f-]{36})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return null;
  const [, id, expiry, signature] = match;
  const expected = createHmac('sha256', taskKey()).update(`${id}.${expiry}`).digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  const date = new Date(Number(expiry));
  if (!Number.isFinite(date.getTime())) return null;
  return { id, expiresAt: date.toISOString() };
}

function cleanText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= limit ? text : null;
}

type AttachmentMeta = { name: string; type: string; size: number; path: string; createdAt: string };
function cleanAttachmentName(name: unknown): string { return String(name || 'attachment').replace(/[^\w.()\-\u4e00-\u9fff ]/g, '_').slice(0, 120) || 'attachment'; }
function cleanupAttachments(): void {
  try {
    if (!fs.existsSync(ATTACHMENT_DIR)) return;
    const cutoff = Date.now() - ATTACHMENT_TTL_MS;
    for (const name of fs.readdirSync(ATTACHMENT_DIR)) {
      const file = path.join(ATTACHMENT_DIR, name);
      try { if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file); } catch { /* 单个过期文件失败不影响其它任务 */ }
    }
  } catch { /* 磁盘清理失败不影响任务接口 */ }
}
function saveAttachments(taskId: string, raw: unknown): AttachmentMeta[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (raw.length > MAX_ATTACHMENTS) throw new Error(`附件最多 ${MAX_ATTACHMENTS} 个`);
  fs.mkdirSync(ATTACHMENT_DIR, { recursive: true });
  const saved: AttachmentMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new Error('附件格式无效');
    const input = item as { name?: unknown; type?: unknown; dataUrl?: unknown };
    const match = typeof input.dataUrl === 'string' ? /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(input.dataUrl) : null;
    if (!match) throw new Error('附件必须是 base64 data URL');
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('单个附件不能超过 5MB');
    const stored = `${taskId}-${randomUUID()}.bin`;
    fs.writeFileSync(path.join(ATTACHMENT_DIR, stored), buffer, { flag: 'wx' });
    saved.push({ name: cleanAttachmentName(input.name), type: match[1], size: buffer.length, path: stored, createdAt: new Date().toISOString() });
  }
  return saved;
}
function attachmentMeta(taskId: string): AttachmentMeta[] {
  const file = path.join(ATTACHMENT_DIR, `${taskId}.json`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as AttachmentMeta[]; } catch { return []; }
}
function writeAttachmentMeta(taskId: string, raw: unknown): AttachmentMeta[] {
  const list = saveAttachments(taskId, raw);
  fs.mkdirSync(ATTACHMENT_DIR, { recursive: true });
  fs.writeFileSync(path.join(ATTACHMENT_DIR, `${taskId}.json`), JSON.stringify(list));
  return list;
}
function deleteAttachmentMeta(taskId: string): void {
  for (const a of attachmentMeta(taskId)) { try { fs.rmSync(path.join(ATTACHMENT_DIR, a.path), { force: true }); } catch {} }
  try { fs.rmSync(path.join(ATTACHMENT_DIR, `${taskId}.json`), { force: true }); } catch {}
}
function saveUploadedFile(taskId: string, buffer: Buffer, name: string, type: string): AttachmentMeta {
  if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('文件不能为空且不能超过 5MB');
  fs.mkdirSync(ATTACHMENT_DIR, { recursive: true });
  const stored = `${taskId}-${randomUUID()}.bin`;
  fs.writeFileSync(path.join(ATTACHMENT_DIR, stored), buffer, { flag: 'wx' });
  const cleanName = cleanAttachmentName(name) || 'uploaded-file';
  const item: AttachmentMeta = { name: cleanName, type: detectUploadType(cleanName, type, buffer), size: buffer.length, path: stored, createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(ATTACHMENT_DIR, `${taskId}.json`), JSON.stringify([item]));
  return item;
}
function detectUploadType(name: string, declared: string, buffer: Buffer): string {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString() === '%PDF') return 'application/pdf';
  const ext = path.extname(name).toLowerCase();
  const known: Record<string, string> = { '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.zip': 'application/zip', '.gz': 'application/gzip', '.pdf': 'application/pdf' };
  return known[ext] || declared || 'application/octet-stream';
}
cleanupAttachments();
const attachmentCleanupTimer = setInterval(cleanupAttachments, 60 * 60 * 1000);
attachmentCleanupTimer.unref();

function linkBase(req: Request): string {
  // 公网链接以部署配置为准，避免 Host / X-Forwarded-Host 污染任务与回报地址。
  const configured = config.publicBaseUrl.trim();
  return configured && /^https?:\/\//i.test(configured) && !isLocalBaseUrl()
    ? configured.replace(/\/+$/, '')
    : deriveBase(req);
}

function row(model: AgentModel | AgentTaskModel): Record<string, unknown> {
  return model.get({ plain: true }) as Record<string, unknown>;
}

function safeMarkdown(source: string): string {
  // Agent 回报通常来自终端输出，单个换行也应在网页中保留；否则 Markdown
  // 会按规范把它折叠为空格，导致 console 与对话页显示不一致。
  const html = marked.parse(source, { async: false, breaks: true, gfm: true }) as string;
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'h1', 'h2', 'h3'],
    allowedAttributes: { a: ['href', 'title', 'rel', 'target'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: { a: (_tag, attrs) => ({ tagName: 'a', attribs: { ...attrs, rel: 'noopener noreferrer nofollow', target: '_blank' } }) },
  });
}
function safeTaskContent(source: string): string {
  const html = /<\/?[a-z][^>]*>/i.test(source) ? source : marked.parse(source, { async: false, breaks: true, gfm: true }) as string;
  return sanitizeHtml(html, {
    // contenteditable editors commonly represent each Enter-separated line as a
    // <div>. Keep the block element so sanitizing submitted HTML does not join
    // the lines together.
    allowedTags: ['p', 'div', 'br', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'pre', 'code', 'a', 'img'],
    allowedAttributes: { img: ['src', 'alt', 'title', 'width', 'height'] },
    allowedSchemes: ['http', 'https', 'mailto', 'data', 'attachment'],
    allowedSchemesByTag: { img: ['data', 'attachment', 'http', 'https'] },
  });
}
function taskContentWithAttachmentUrls(source: string, taskId: string, token: string, req: Request): string {
  let html = safeTaskContent(source);
  const attachments = attachmentMeta(taskId);
  html = html.replace(/src=["']attachment:\/\/(\d+)["']/gi, (_all, index) => {
    const item = attachments[Number(index)];
    return item ? `src="${linkBase(req)}/api/tasks/${token}/attachments/${encodeURIComponent(item.path)}"` : 'src=""';
  });
  return html;
}

async function taskFromToken(token: string): Promise<Record<string, unknown> | null> {
  const parts = tokenParts(token);
  if (!parts || Date.parse(parts.expiresAt) <= Date.now()) return null;
  const task = await AgentTaskModel.findByPk(parts.id);
  if (!task) return null;
  const data = row(task);
  return data.tokenExpiresAt === parts.expiresAt && data.agentId ? data : null;
}

function rateLimited(req: Request): boolean {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const item = reportAttempts.get(ip);
  if (!item || item.until <= now) {
    reportAttempts.set(ip, { count: 1, until: now + 60_000 });
  } else {
    item.count++;
    if (item.count > 60) return true;
  }
  if (reportAttempts.size > 1000) {
    for (const [k, v] of reportAttempts) if (v.until <= now) reportAttempts.delete(k);
  }
  return false;
}

function adminSidebarHtml(selectedId = ''): string {
  return `<aside class="agent-sidebar" aria-label="Agent 列表">
<h2>Agent 列表</h2>
<details class="card agent-create"><summary>创建 Agent</summary><form id="create-agent">
<label for="agent-name">Agent 名称</label><input id="agent-name" name="name" maxlength="100" required>
<label for="agent-description">描述</label><textarea id="agent-description" name="description" maxlength="2000" rows="2"></textarea>
<p><button class="btn" type="submit">创建 Agent</button></p><p id="create-status" role="status"></p>
</form></details>
<div id="agent-list" class="empty" data-selected="${esc(selectedId)}">加载中…</div>
</aside>
<script>
(()=>{
const list=document.getElementById('agent-list'), status=document.getElementById('create-status');let latestReports={};
async function loadAgents(){
  const r=await fetch('/admin/api/agents');
  if(!r.ok){list.textContent='加载失败';return;}
  let agents=await r.json();latestReports=Object.fromEntries(agents.map(a=>[a.id,a.lastReportAt]));const selectedReport=latestReports[list.dataset.selected];if(selectedReport)localStorage.setItem('mcp-agent-seen-admin-'+list.dataset.selected,String(Date.parse(selectedReport)));const order=JSON.parse(localStorage.getItem('mcp-agent-order-admin')||'[]');agents.sort((a,b)=>{const ai=order.indexOf(a.id),bi=order.indexOf(b.id);return ai<0?(bi<0?0:-1):bi<0?1:ai-bi;});list.replaceChildren();
  if(!agents.length){list.className='empty';list.textContent='暂无 Agent，请先创建';return;}
  list.className='agent-list';
  for(const a of agents){const c=document.createElement('div');c.className='agent-list-item';c.draggable=true;c.dataset.agentId=a.id;
    if(a.id===list.dataset.selected)c.classList.add('selected');
    const link=document.createElement('a');link.href='/admin/agents/'+encodeURIComponent(a.id);link.textContent=a.name;
    const p=document.createElement('p');if(a.description)p.textContent=a.description;c.append(p);
    if(a.lastActivityAt){const small=document.createElement('small');small.textContent='最后对话：'+new Date(a.lastActivityAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});c.append(small);}
    const seen=Number(localStorage.getItem('mcp-agent-seen-admin-'+a.id)||0);if(a.lastReportAt&&Date.parse(a.lastReportAt)>seen){const badge=document.createElement('span');badge.className='agent-unread';badge.textContent='新回报';c.append(badge);}
    const menu=document.createElement('details');menu.className='agent-menu';const summary=document.createElement('summary');summary.textContent='⋯';summary.title='Agent 菜单';const actions=document.createElement('div');actions.className='agent-menu-popover';const move=document.createElement('button');move.type='button';move.className='text-link';move.textContent='移动到顶部';move.addEventListener('click',()=>{const ids=[...list.children].map(x=>x.dataset.agentId).filter(id=>id!==a.id);ids.unshift(a.id);localStorage.setItem('mcp-agent-order-admin',JSON.stringify(ids));menu.open=false;loadAgents();});const del=document.createElement('button');del.type='button';del.className='text-link danger-link';del.textContent='删除';del.addEventListener('click',async()=>{if(!confirm('确认删除 Agent“'+a.name+'”？其任务、附件和自动任务状态也会删除。'))return;del.disabled=true;const rr=await fetch('/admin/api/agents/'+encodeURIComponent(a.id),{method:'DELETE'});const dd=await rr.json().catch(()=>({}));if(!rr.ok){del.disabled=false;status.textContent=dd.error||'删除失败';return;}if(a.id===list.dataset.selected){history.pushState({},'', '/admin/agents');document.querySelector('.agent-workspace-main').innerHTML='<h1>AI 对话</h1><p class="muted">从左侧选择 Agent，或创建一个 Agent 开始对话。</p>'; }status.textContent='Agent 已删除';loadAgents();});actions.append(move,del);menu.append(summary,actions);
    c.prepend(link);c.append(menu);c.addEventListener('click',e=>{if(menu.contains(e.target))return;e.preventDefault();openAgent(link.href);});c.addEventListener('dragstart',e=>e.dataTransfer.setData('text/plain',a.id));c.addEventListener('dragover',e=>e.preventDefault());c.addEventListener('drop',e=>{e.preventDefault();const from=e.dataTransfer.getData('text/plain'),to=a.id,ids=[...list.children].map(x=>x.dataset.agentId);ids.splice(ids.indexOf(to),0,ids.splice(ids.indexOf(from),1)[0]);localStorage.setItem('mcp-agent-order-admin',JSON.stringify(ids));loadAgents();});list.append(c);}
}
async function openAgent(url){const workspace=document.querySelector('.agent-workspace-main');if(!workspace)return;const r=await fetch(url);if(!r.ok)return;const doc=new DOMParser().parseFromString(await r.text(),'text/html');const incoming=doc.querySelector('.agent-workspace-main');if(!incoming)return;workspace.replaceWith(incoming);incoming.querySelectorAll('script').forEach(s=>{const n=document.createElement('script');n.textContent=s.textContent;document.body.append(n);n.remove();});const id=url.split('/').pop();if(id){list.dataset.selected=decodeURIComponent(id);const reportAt=latestReports[decodeURIComponent(id)];if(reportAt)localStorage.setItem('mcp-agent-seen-admin-'+decodeURIComponent(id),String(Date.parse(reportAt)));}history.pushState({},'',url);loadAgents();}
window.addEventListener?.('popstate',()=>{if(location.pathname.startsWith('/admin/agents/'))openAgent(location.pathname);});
document.getElementById('create-agent').addEventListener('submit',async e=>{
  e.preventDefault();status.textContent='创建中…';const f=new FormData(e.target);
  const r=await fetch('/admin/api/agents',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:f.get('name'),description:f.get('description')})});
  const data=await r.json();
  if(!r.ok){status.textContent=data.error||'创建失败';return;}
  const order=JSON.parse(localStorage.getItem('mcp-agent-order-admin')||'[]');localStorage.setItem('mcp-agent-order-admin',JSON.stringify([data.id,...order.filter(id=>id!==data.id)]));
  window.location.assign('/admin/agents/'+encodeURIComponent(data.id));
});
loadAgents().catch(()=>{list.textContent='加载失败';});
if(typeof setInterval==='function')setInterval(()=>loadAgents().catch(()=>{}),5000);
})();
</script>`;
}

function listHtml(base: string): string {
  return page({ title: 'AI 对话', base, active: 'admin', adminTab: 'agents', bodyClass: 'admin-agents-dark agent-workspace-page', body: `
<div class="agent-workspace">${adminSidebarHtml()}
<main class="agent-workspace-main"><h1>AI 对话</h1><p class="muted">从左侧选择 Agent，或创建一个 Agent 开始对话。</p></main></div>` });
}

function conversationHtml(base: string, agent: Record<string, unknown>): string {
  return page({ title: `与 ${String(agent.name)} 对话`, base, active: 'admin', adminTab: 'agents', bodyClass: 'agent-conversation agent-workspace-page', body: `
<div class="agent-workspace">${adminSidebarHtml(String(agent.id))}
<main class="agent-workspace-main"><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>
<div id="messages" class="empty">加载中…</div>
<form id="create-task" class="card"><div class="task-form-header"><label for="task-content">任务内容</label><span class="task-form-links"><select id="template-select" class="btn small alt" aria-label="任务模板"><option value="">模板</option></select><button id="upload-task-link" class="btn small alt" type="button">上传文件任务</button><button id="all-tasks-link" class="text-link" type="button">显示全部任务</button></span></div>
<div id="task-content" class="rich-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="输入任务，支持粘贴图片或选择附件"></div>
<div id="template-panel" class="template-panel card" hidden>
  <div class="template-panel-head"><strong>任务模板</strong><button id="template-close" class="text-link" type="button">收起</button></div>
  <div class="template-toolbar"><select id="template-manage-select"><option value="">选择模板…</option></select><button id="template-use" class="btn small" type="button">使用</button><button id="template-edit" class="btn small alt" type="button" disabled>编辑</button><button id="template-delete" class="btn small danger" type="button" disabled>删除</button></div>
  <div id="template-form" hidden><label for="template-name">模板名称</label><input id="template-name" maxlength="80"><label for="template-body">模板内容</label><textarea id="template-body" rows="5" maxlength="20000"></textarea><div class="row"><button id="template-save" class="btn small" type="button">保存模板</button><button id="template-cancel" class="btn small alt" type="button">取消</button></div></div>
  <button id="template-add" class="text-link" type="button">＋ 新建模板</button><p class="muted">模板只保存在当前浏览器，可随时编辑、删除或一键填入任务。</p>
</div>
<div class="editor-tools"><label class="file-picker" for="task-files">📎 选择或拖入文件</label><input id="task-files" type="file" multiple><span class="file-hint">单个 ≤5MB · 保存 1 天</span><span id="task-attachments" class="file-chips"></span></div>
<div class="task-actions"><label class="switch-control"><input id="automation-switch" type="checkbox"><span class="switch-slider" aria-hidden="true"></span><span>自动任务</span></label><button id="unreported-toggle" class="text-link" type="button" aria-pressed="false">仅看未回报</button><button class="btn task-submit" type="submit">生成任务链接</button></div><p id="automation-state" class="muted" role="status">读取自动任务状态…</p><p id="task-status" class="muted" role="status"></p>
</form>
<script>
(()=>{
const agentId=${JSON.stringify(String(agent.id))};
const messages=document.getElementById('messages'),status=document.getElementById('task-status');
const automationSwitch=document.getElementById('automation-switch'),automationState=document.getElementById('automation-state'),unreportedToggle=document.getElementById('unreported-toggle');
const templatePanel=document.getElementById('template-panel'),templateSelect=document.getElementById('template-select'),templateManageSelect=document.getElementById('template-manage-select'),templateForm=document.getElementById('template-form'),templateName=document.getElementById('template-name'),templateBody=document.getElementById('template-body');
let templates=[];let editingTemplate=null;
async function loadTemplates(){try{const r=await fetch('/api/templates');const parsed=await r.json();if(!r.ok)throw new Error(parsed.error||'模板加载失败');templates=Array.isArray(parsed)?parsed:[];}catch(error){templates=[];status.textContent=error.message||'模板加载失败';}renderTemplates();}
async function saveTemplate(){const name=templateName.value.trim(),content=templateBody.value.trim();if(!name||!content){status.textContent='模板名称和内容不能为空';return;}const now=new Date().toISOString();const url=editingTemplate?'/api/templates/'+encodeURIComponent(editingTemplate):'/api/templates';const r=await fetch(url,{method:editingTemplate?'PATCH':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,content})});const data=await r.json();if(!r.ok){status.textContent=data.error||'模板保存失败';return;}if(editingTemplate){templates=templates.map(t=>t.id===editingTemplate?data:t);}else templates.unshift(data);renderTemplates();templateForm.hidden=true;editingTemplate=null;status.textContent='模板已保存';}
function renderTemplates(){const selected=templateManageSelect.value;templateSelect.replaceChildren(new Option('模板',''),...templates.map(t=>new Option(t.name,t.id)),new Option('编辑模板…','__edit__'));templateManageSelect.replaceChildren(new Option('选择模板…',''),...templates.map(t=>new Option(t.name,t.id)));templateManageSelect.value=templates.some(t=>t.id===selected)?selected:'';const active=templates.find(t=>t.id===templateManageSelect.value);document.getElementById('template-edit').disabled=!active;document.getElementById('template-delete').disabled=!active;}
function openTemplateForm(t){editingTemplate=t?.id||null;templateName.value=t?.name||'';templateBody.value=t?.content||'';templateForm.hidden=false;templateName.focus();}
function insertTemplateContent(html){const editor=document.getElementById('task-content');editor.focus();const selection=window.getSelection();let range=selection&&selection.rangeCount?selection.getRangeAt(0):null;if(!range||!editor.contains(range.commonAncestorContainer)){range=document.createRange();range.selectNodeContents(editor);range.collapse(false);}range.deleteContents();const fragment=range.createContextualFragment(html);const last=fragment.lastChild;range.insertNode(fragment);if(last){range.setStartAfter(last);range.collapse(true);selection.removeAllRanges();selection.addRange(range);}}
templateSelect.addEventListener('change',()=>{const t=templates.find(x=>x.id===templateSelect.value);if(templateSelect.value==='__edit__'){templatePanel.hidden=false;templateSelect.value='';loadTemplates();return;}if(t){insertTemplateContent(t.content);status.textContent='已插入模板，可继续编辑。';}templateSelect.value='';});document.getElementById('template-close').addEventListener('click',()=>{templatePanel.hidden=true;});document.getElementById('template-add').addEventListener('click',()=>openTemplateForm());document.getElementById('template-cancel').addEventListener('click',()=>{templateForm.hidden=true;editingTemplate=null;});templateManageSelect.addEventListener('change',renderTemplates);document.getElementById('template-use').addEventListener('click',()=>{const t=templates.find(x=>x.id===templateManageSelect.value);if(!t)return;insertTemplateContent(t.content);status.textContent='已插入模板，可继续编辑。';});document.getElementById('template-edit').addEventListener('click',()=>{const t=templates.find(x=>x.id===templateManageSelect.value);if(t)openTemplateForm(t);});document.getElementById('template-delete').addEventListener('click',async()=>{const t=templates.find(x=>x.id===templateManageSelect.value);if(!t||!confirm('确认删除模板“'+t.name+'”？'))return;const r=await fetch('/api/templates/'+encodeURIComponent(t.id),{method:'DELETE'});if(!r.ok){status.textContent='模板删除失败';return;}templates=templates.filter(x=>x.id!==t.id);renderTemplates();status.textContent='模板已删除';});document.getElementById('template-save').addEventListener('click',()=>saveTemplate());
loadTemplates();
let onlyUnreported=false,showAllTasks=false;
document.getElementById('upload-task-link').addEventListener('click',async()=>{const button=document.getElementById('upload-task-link');button.disabled=true;status.textContent='正在生成上传任务…';try{const r=await fetch('/admin/api/agents/'+encodeURIComponent(agentId)+'/upload-tasks',{method:'POST',headers:{'Content-Type':'application/json'}});const data=await r.json();if(!r.ok)throw new Error(data.error||'生成失败');status.textContent='上传任务已生成，命令已复制；在 Linux 终端命令末尾加文件路径后执行。';await copyGeneratedText(data.command);loadTasks();}catch(error){status.textContent=error.message||'生成失败';}finally{button.disabled=false;}});
document.getElementById('all-tasks-link').addEventListener('click',()=>{showAllTasks=!showAllTasks;loadTasks();messages.scrollIntoView({behavior:'smooth',block:'start'});});
unreportedToggle.addEventListener('click',()=>{onlyUnreported=!onlyUnreported;unreportedToggle.setAttribute('aria-pressed',String(onlyUnreported));unreportedToggle.textContent=onlyUnreported?'显示全部任务':'仅看未回报';loadTasks();});
async function loadAutomation(){const r=await fetch('/admin/api/agents/'+encodeURIComponent(agentId)+'/automation');if(!r.ok)return;const data=await r.json();const state=data.state;automationSwitch.checked=state==='on'||state==='starting';automationSwitch.disabled=state==='starting'||state==='stopping';automationState.textContent=({off:'自动任务未开启',starting:'等待 AI 启动并回报',on:'AI 已确认启动',stopping:'等待 AI 领取停止任务并回报'})[state]||'状态未知';}
automationSwitch.addEventListener('change',async()=>{const enabling=automationSwitch.checked;automationSwitch.disabled=true;try{const r=await fetch('/admin/api/agents/'+encodeURIComponent(agentId)+'/automation/'+(enabling?'start':'stop'),{method:'POST'});const data=await r.json();if(!r.ok)throw new Error(data.error||'操作失败');if(enabling){const copied=await copyGeneratedText(shareText(data.url));automationState.textContent=copied?'启动指令已复制，请粘贴给 AI':'启动指令已创建，请复制任务链接交给 AI';}else automationState.textContent='停止任务已创建，等待 AI 自动领取';await loadAutomation();}catch(error){automationSwitch.checked=!enabling;automationState.textContent=error.message||'操作失败';automationSwitch.disabled=false;}});
window.pendingTaskAttachments=[];
function addTaskFile(file){return new Promise((resolve,reject)=>{if(file.size>5*1024*1024){reject(new Error('单个附件不能超过 5MB'));return;}const reader=new FileReader();reader.onload=()=>{window.pendingTaskAttachments.push({name:file.name,type:file.type||'application/octet-stream',dataUrl:reader.result});resolve(reader.result);};reader.onerror=()=>reject(new Error('读取附件失败'));reader.readAsDataURL(file);});}
function refreshAttachmentList(){const box=document.getElementById('task-attachments');box.replaceChildren();if(!window.pendingTaskAttachments.length)return;const label=document.createElement('span');label.textContent='已添加附件（提交后保存 1 天）：';box.append(label,...window.pendingTaskAttachments.map(file=>{const chip=document.createElement('span');chip.className='file-chip';chip.textContent=file.name;return chip;}));}
function prepareTaskContent(){const clone=document.getElementById('task-content').cloneNode(true);const images=[...clone.querySelectorAll('img')];images.forEach(img=>{const index=window.pendingTaskAttachments.findIndex(a=>a.dataUrl===img.getAttribute('src'));if(index>=0)img.setAttribute('src','attachment://'+index);else img.removeAttribute('src');});return clone.innerHTML;}
document.getElementById('task-files').addEventListener('change',async e=>{try{for(const file of e.target.files)await addTaskFile(file);refreshAttachmentList();}catch(err){status.textContent=err.message||'附件读取失败';}});
const taskContentEditor=document.getElementById('task-content');
for(const eventName of ['dragenter','dragover'])taskContentEditor.addEventListener(eventName,e=>{e.preventDefault();e.stopPropagation();taskContentEditor.classList.add('dragging');});
for(const eventName of ['dragleave','drop'])taskContentEditor.addEventListener(eventName,e=>{e.preventDefault();e.stopPropagation();taskContentEditor.classList.remove('dragging');});
taskContentEditor.addEventListener('drop',async e=>{const files=[...(e.dataTransfer?.files||[])];if(!files.length)return;try{for(const file of files)await addTaskFile(file);refreshAttachmentList();status.textContent='附件已添加';}catch(err){status.textContent=err.message||'附件读取失败';}});
document.getElementById('task-content').addEventListener('paste',async e=>{const items=[...(e.clipboardData?.items||[])];const images=items.filter(item=>item.kind==='file'&&item.type.startsWith('image/'));if(!images.length)return;e.preventDefault();for(const item of images){const file=item.getAsFile();if(!file)continue;try{const dataUrl=await addTaskFile(file);const editor=document.getElementById('task-content');const img=document.createElement('img');img.src=dataUrl;img.alt=file.name;img.style.maxWidth='240px';img.style.display='block';editor.append(img,document.createElement('br'));}catch(err){status.textContent=err.message||'图片读取失败';}}refreshAttachmentList();});
async function copyGeneratedText(text){
  if(navigator.clipboard&&navigator.clipboard.writeText){
    try{await navigator.clipboard.writeText(text);return true;}catch(_err){}
  }
  const ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');
  ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();
  let ok=false;try{ok=document.execCommand('copy');}catch(_err){ok=false;}
  document.body.removeChild(ta);return ok;
}
function shareText(url){return '请阅读这个任务，并按要求回报结果。\\n'+url;}
const knownReported=new Set(), expandedTaskLinks=new Set(), expandedTaskReplies=new Set(), audioContext=window.AudioContext?new AudioContext():null;
let taskListInitialized=false, initialTaskScrollPending=true;
function shouldDeferTaskRefresh(){
  const active=document.activeElement;
  if(active&&((active instanceof HTMLElement&&active.isContentEditable)||active.tagName==='INPUT'||active.tagName==='TEXTAREA'))return true;
  const selection=window.getSelection();
  return !!selection&&selection.rangeCount>0&&!selection.isCollapsed&&selection.toString().trim().length>0;
}
function formatLocalTime(value){const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});}
function playReportSound(){
  if(!audioContext)return;
  try{const now=audioContext.currentTime, oscillator=audioContext.createOscillator(), gain=audioContext.createGain();
    oscillator.type='sine';oscillator.frequency.setValueAtTime(880,now);oscillator.frequency.setValueAtTime(1175,now+0.12);
    gain.gain.setValueAtTime(0.0001,now);gain.gain.exponentialRampToValueAtTime(0.16,now+0.02);gain.gain.exponentialRampToValueAtTime(0.0001,now+0.32);
    oscillator.connect(gain);gain.connect(audioContext.destination);oscillator.start(now);oscillator.stop(now+0.34);
  }catch(_err){}
}
async function loadTasks(){
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10000);
  let r;
  try{r=await fetch('/admin/api/agents/'+encodeURIComponent(agentId)+'/tasks',{credentials:'same-origin',signal:controller.signal});}
  catch(error){messages.innerHTML='<p class="muted">对话列表加载失败，请检查登录状态或网络连接。</p><button class="btn small" type="button" onclick="loadTasks()">重试</button>';return;}
  finally{clearTimeout(timeout);}
  if(!r.ok){if(r.status===401||r.status===403){messages.innerHTML='<p class="muted">Admin 登录已过期，请重新登录后刷新。</p><a class="btn small" href="/admin/login">重新登录</a>';}else messages.textContent='加载失败（HTTP '+r.status+'）';return;}
  const tasks=await r.json();
  if(!taskListInitialized){const latest=tasks.slice().reverse().find(t=>t.result!==null);if(latest)expandedTaskReplies.add(latest.id);}
  const hasNewReport=taskListInitialized&&tasks.some(t=>t.result!==null&&!knownReported.has(t.id));
  tasks.forEach(t=>{if(t.result!==null)knownReported.add(t.id);});
  const taskIds=new Set(tasks.map(t=>t.id));
  for(const id of expandedTaskLinks)if(!taskIds.has(id))expandedTaskLinks.delete(id);
  const filteredTasks=onlyUnreported?tasks.filter(t=>t.result===null):tasks;
  const visibleTasks=showAllTasks?filteredTasks:filteredTasks.slice(-5);
  document.getElementById('all-tasks-link').textContent=showAllTasks?'仅显示最近 5 个任务':'显示全部任务';
  messages.replaceChildren();
  if(!visibleTasks.length){messages.className='empty';messages.textContent=onlyUnreported?'暂无未回报任务':'暂无对话。输入任务后生成链接。';taskListInitialized=true;return;}
  messages.className='';
  for(const t of visibleTasks){const c=document.createElement('section');c.className=t.result!==null?'card task-reported':'card';c.id='task-'+t.id;
    const label=document.createElement('strong');label.textContent='你 · '+formatLocalTime(t.createdAt);const anchor=document.createElement('a');anchor.className='task-anchor';anchor.href='#'+c.id;anchor.title='复制任务锚点';anchor.setAttribute('aria-label','任务锚点');anchor.textContent='¶';label.append(' ',anchor);
    const menu=document.createElement('details');menu.className='task-menu';const menuButton=document.createElement('summary');menuButton.title='任务菜单';menuButton.textContent='⋯';const deleteButton=document.createElement('button');deleteButton.type='button';deleteButton.className='text-link danger-link';deleteButton.textContent='删除';deleteButton.addEventListener('click',async()=>{if(!window.confirm('确定删除这个任务？删除后无法恢复。'))return;deleteButton.disabled=true;const rr=await fetch('/admin/api/tasks/'+encodeURIComponent(t.id),{method:'DELETE'});if(!rr.ok){deleteButton.disabled=false;status.textContent='删除失败';return;}menu.open=false;status.textContent='任务已删除';loadTasks();});menu.append(menuButton,deleteButton);c.append(menu);
    const content=document.createElement('div');content.className='task-content';content.contentEditable='false';if(t.contentHtml)content.innerHTML=t.contentHtml;else content.textContent=t.content;
    c.append(label,content);
    const editAttachments=document.createElement('div');editAttachments.className='edit-attachments';editAttachments.hidden=true;
    if(t.attachments?.length){const heading=document.createElement('span');heading.textContent='附件：';editAttachments.append(heading,...t.attachments.map(a=>{const name=document.createElement('span');name.className='file-chip';name.textContent=a.name;return name;}));c.append(editAttachments);}
    const editActions=document.createElement('div');editActions.className='row';
    const editButton=document.createElement('button');editButton.type='button';editButton.className='btn small alt';editButton.textContent='编辑';
    const saveButton=document.createElement('button');saveButton.type='button';saveButton.className='btn small';saveButton.textContent='保存并重新生成链接';saveButton.hidden=true;
    const cancelButton=document.createElement('button');cancelButton.type='button';cancelButton.className='btn small alt';cancelButton.textContent='取消';cancelButton.hidden=true;
    const linkToggle=document.createElement('button');linkToggle.type='button';linkToggle.className='btn small link-toggle';linkToggle.textContent='显示任务链接';
    editActions.append(editButton,saveButton,cancelButton,linkToggle);c.append(editActions);
    let originalContent=t.content;
    const markdownSource=typeof t.content==='string'&&!t.content.includes('<');
    if(t.uploadCommand){
      editButton.textContent='复制命令';
      editButton.addEventListener('click',async()=>{const copied=await copyGeneratedText(t.uploadCommand);status.textContent=copied?'上传命令已复制。':'复制失败，请手动选中命令。';});
      saveButton.hidden=true;cancelButton.hidden=true;
    }else{
      editButton.addEventListener('click',()=>{originalContent=content.innerHTML;content.innerHTML=t.content;content.contentEditable='true';content.classList.add('editing');editAttachments.hidden=false;editButton.hidden=true;saveButton.hidden=false;cancelButton.hidden=t.result!==null;content.focus();});
      cancelButton.addEventListener('click',()=>{content.innerHTML=originalContent;content.contentEditable='false';content.classList.remove('editing');editAttachments.hidden=true;editButton.hidden=false;saveButton.hidden=true;cancelButton.hidden=true;});
      saveButton.addEventListener('click',async()=>{const next=(content.innerHTML||'').trim();if(!next){status.textContent='任务内容不能为空';return;}saveButton.disabled=true;const rr=await fetch('/admin/api/tasks/'+encodeURIComponent(t.id),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:next})});const dd=await rr.json();saveButton.disabled=false;if(!rr.ok){status.textContent=dd.error||'编辑失败';return;}status.textContent='任务已更新并重新生成链接。';await copyGeneratedText(shareText(dd.url));loadTasks();});
    }
    const linkBox=document.createElement('div');linkBox.className='codeblock';
    const head=document.createElement('div');head.className='cb-head';
    const title=document.createElement('span');title.className='cb-title';title.textContent='任务链接（请交给 CLI AI）';
    const openLink=document.createElement('a');openLink.className='btn small link-open';openLink.href=t.url;openLink.target='_blank';openLink.rel='noopener';openLink.textContent='查看任务';
    const copy=document.createElement('button');copy.type='button';copy.className='btn small copy';copy.textContent='复制';
    const copyText=t.uploadCommand||shareText(t.url); title.textContent=t.uploadCommand?'文件上传命令（末尾加文件路径）':'任务链接（请交给 CLI AI）';
    head.append(title,openLink,copy);const pre=document.createElement('pre');const code=document.createElement('code');code.textContent=copyText;pre.append(code);linkBox.append(head,pre);c.append(linkBox);
    linkBox.hidden=!expandedTaskLinks.has(t.id);linkToggle.textContent=linkBox.hidden?'显示任务链接':'收起任务链接';linkToggle.setAttribute('aria-expanded',String(!linkBox.hidden));
    if(t.uploadCommand){linkToggle.hidden=true;linkBox.hidden=true;}
    linkToggle.addEventListener('click',()=>{linkBox.hidden=!linkBox.hidden;if(linkBox.hidden)expandedTaskLinks.delete(t.id);else expandedTaskLinks.add(t.id);linkToggle.textContent=linkBox.hidden?'显示任务链接':'收起任务链接';linkToggle.setAttribute('aria-expanded',String(!linkBox.hidden));});
    if(t.attachments?.length){const files=document.createElement('div');files.className='attachment-list';for(const a of t.attachments){const item=document.createElement('a');item.href=a.url;item.target='_blank';item.rel='noopener';item.textContent=a.name+' ('+Math.round(a.size/1024)+' KB)';files.append(item);}c.append(files);}
    if(t.result!==null){const reply=document.createElement('details');reply.className='task-reply';reply.open=expandedTaskReplies.has(t.id);
      const who=document.createElement('summary');who.textContent='Agent 回报 · '+formatLocalTime(t.reportedAt);
      const body=document.createElement('div');body.className='task-reply-body';body.innerHTML=t.resultHtml;
      reply.addEventListener('toggle',()=>{if(reply.open)expandedTaskReplies.add(t.id);else expandedTaskReplies.delete(t.id);});reply.append(who,body);c.append(reply);
    }else{const pending=document.createElement('p');pending.className='muted';pending.textContent='等待回报 · 链接有效期至 '+formatLocalTime(t.tokenExpiresAt);c.append(pending);}
    messages.append(c);}
  taskListInitialized=true;
  if(initialTaskScrollPending){initialTaskScrollPending=false;requestAnimationFrame(()=>{const target=messages.lastElementChild;if(target)target.scrollIntoView({behavior:'auto',block:'start'});});}
  if(hasNewReport)playReportSound();
}
document.getElementById('create-task').addEventListener('submit',async e=>{
  e.preventDefault();status.textContent='生成中…';const content=prepareTaskContent();const attachments=window.pendingTaskAttachments||[];
  const r=await fetch('/admin/api/agents/'+encodeURIComponent(agentId)+'/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content,attachments})});
  const data=await r.json();
  if(!r.ok){status.textContent=data.error||'生成失败';return;}
  document.getElementById('task-content').innerHTML='';document.getElementById('task-files').value='';window.pendingTaskAttachments=[];refreshAttachmentList();
  const copied=await copyGeneratedText(shareText(data.url));
  status.textContent=copied?'链接已生成并自动复制，有效期 7 天。链接持有人可读取任务并回报。':'链接已生成，但浏览器未能自动复制，请点击“复制”。';
  loadTasks();
});
loadAutomation().catch(()=>{});loadTasks().catch(()=>{messages.textContent='加载失败';});setInterval(()=>{loadAutomation().catch(()=>{});if(!shouldDeferTaskRefresh())loadTasks().catch(()=>{});},5000);
})();
</script></main></div>` });
}

function userAi(req: Request): userStore.User | null {
  const user = authenticateWebUserRequest(req);
  return user && userStore.canUseAiChat(user) ? { ...user, aiChatEnabled: true } : null;
}

function visibleAgent(id: string, userId: string): Promise<AgentModel | null> {
  return AgentModel.findOne({ where: { id, [Op.or]: [{ createdBy: 'admin' }, { createdBy: userId }] } });
}

function templateOwner(req: Request): string | null {
  if (isAdminRequest(req)) return 'admin';
  return userAi(req)?.id ?? null;
}

function templateJson(model: AgentTemplateModel): Record<string, unknown> {
  return { id: model.get('id'), name: model.get('name'), content: model.get('content'), createdAt: model.get('createdAt'), updatedAt: model.get('updatedAt') };
}

async function lastTaskTimes(agentIds: string[]): Promise<Map<string, string>> {
  const rows = await AgentTaskModel.findAll({ where: { agentId: agentIds }, order: [['createdAt', 'DESC']], attributes: ['agentId', 'createdAt', 'reportedAt'] });
  const result = new Map<string, string>();
  for (const row of rows) { const id = String(row.get('agentId')); if (!result.has(id)) result.set(id, String(row.get('createdAt'))); }
  return result;
}

async function lastReportTimes(agentIds: string[], createdBy?: string): Promise<Map<string, string>> {
  const rows = await AgentTaskModel.findAll({ where: { agentId: agentIds, reportedAt: { [Op.ne]: null }, ...(createdBy ? { createdBy } : {}) }, order: [['reportedAt', 'DESC']], attributes: ['agentId', 'reportedAt'] });
  const result = new Map<string, string>();
  for (const row of rows) { const id=String(row.get('agentId')); if (!result.has(id)) result.set(id,String(row.get('reportedAt'))); }
  return result;
}

function userSidebarHtml(selectedId = ''): string {
  return `<aside class="agent-sidebar" aria-label="Agent 列表">
<h2>Agent 列表</h2>
<details class="card agent-create"><summary>创建 Agent</summary><form id="create-agent"><label for="agent-name">名称</label><input id="agent-name" name="name" maxlength="100" required><label for="agent-description">描述（可选）</label><textarea id="agent-description" name="description" maxlength="2000"></textarea><button class="btn" type="submit">创建 Agent</button><p id="create-status" class="muted" role="status"></p></form></details>
<div id="agents" class="empty" data-selected="${esc(selectedId)}">加载中…</div>
</aside>
<script>
(()=>{
const box=document.getElementById('agents');let latestReports={};
async function loadAgents(){try{const r=await fetch('/api/user/agents');if(!r.ok)throw new Error();let xs=await r.json();latestReports=Object.fromEntries(xs.map(a=>[a.id,a.lastReportAt]));const selectedReport=latestReports[box.dataset.selected];if(selectedReport)localStorage.setItem('mcp-agent-seen-user-'+box.dataset.selected,String(Date.parse(selectedReport)));const order=JSON.parse(localStorage.getItem('mcp-agent-order-user')||'[]');xs.sort((a,b)=>{const ai=order.indexOf(a.id),bi=order.indexOf(b.id);return ai<0?(bi<0?0:-1):bi<0?1:ai-bi;});box.replaceChildren();if(!xs.length){box.className='empty';box.textContent='暂无可用 Agent，请先创建';return;}box.className='agent-list';for(const a of xs){const c=document.createElement('div');c.className='agent-list-item';c.draggable=true;c.dataset.agentId=a.id;if(a.id===box.dataset.selected)c.classList.add('selected');const l=document.createElement('a');l.href='/agents/'+encodeURIComponent(a.id);l.textContent=a.name;const p=document.createElement('p');if(a.description)p.textContent=a.description;c.append(p);if(a.lastActivityAt){const small=document.createElement('small');small.textContent='最后对话：'+new Date(a.lastActivityAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});c.append(small);}const seen=Number(localStorage.getItem('mcp-agent-seen-user-'+a.id)||0);if(a.lastReportAt&&Date.parse(a.lastReportAt)>seen){const badge=document.createElement('span');badge.className='agent-unread';badge.textContent='新回报';c.append(badge);}const menu=document.createElement('details');menu.className='agent-menu';const summary=document.createElement('summary');summary.textContent='⋯';summary.title='Agent 菜单';const actions=document.createElement('div');actions.className='agent-menu-popover';const move=document.createElement('button');move.type='button';move.className='text-link';move.textContent='移动到顶部';move.addEventListener('click',()=>{const ids=[...box.children].map(x=>x.dataset.agentId).filter(id=>id!==a.id);ids.unshift(a.id);localStorage.setItem('mcp-agent-order-user',JSON.stringify(ids));menu.open=false;loadAgents();});actions.append(move);menu.append(summary,actions);c.prepend(l);c.append(menu);c.addEventListener('click',e=>{if(menu.contains(e.target))return;e.preventDefault();openAgent(l.href);});c.addEventListener('dragstart',e=>e.dataTransfer.setData('text/plain',a.id));c.addEventListener('dragover',e=>e.preventDefault());c.addEventListener('drop',e=>{e.preventDefault();const from=e.dataTransfer.getData('text/plain'),to=a.id,ids=[...box.children].map(x=>x.dataset.agentId);ids.splice(ids.indexOf(to),0,ids.splice(ids.indexOf(from),1)[0]);localStorage.setItem('mcp-agent-order-user',JSON.stringify(ids));loadAgents();});box.append(c);}}catch{box.textContent='加载失败';}}
async function openAgent(url){const workspace=document.querySelector('.agent-workspace-main');if(!workspace)return;const r=await fetch(url);if(!r.ok)return;const doc=new DOMParser().parseFromString(await r.text(),'text/html');const incoming=doc.querySelector('.agent-workspace-main');if(!incoming)return;workspace.replaceWith(incoming);incoming.querySelectorAll('script').forEach(s=>{const n=document.createElement('script');n.textContent=s.textContent;document.body.append(n);n.remove();});const id=url.split('/').pop();if(id){box.dataset.selected=decodeURIComponent(id);const reportAt=latestReports[decodeURIComponent(id)];if(reportAt)localStorage.setItem('mcp-agent-seen-user-'+decodeURIComponent(id),String(Date.parse(reportAt)));}history.pushState({},'',url);loadAgents();}
window.addEventListener?.('popstate',()=>{if(location.pathname.startsWith('/agents/'))openAgent(location.pathname);});
document.getElementById('create-agent').addEventListener('submit',async e=>{e.preventDefault();const status=document.getElementById('create-status');const button=e.target.querySelector('button');button.disabled=true;status.textContent='创建中…';try{const form=new FormData(e.target);const r=await fetch('/api/user/agents',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:form.get('name'),description:form.get('description')})});const data=await r.json();if(!r.ok)throw new Error(data.error||'创建失败');const order=JSON.parse(localStorage.getItem('mcp-agent-order-user')||'[]');localStorage.setItem('mcp-agent-order-user',JSON.stringify([data.id,...order.filter(id=>id!==data.id)]));window.location.assign('/agents/'+encodeURIComponent(data.id));}catch(error){status.textContent=error.message||'创建失败';button.disabled=false;}});
loadAgents();
if(typeof setInterval==='function')setInterval(()=>loadAgents().catch(()=>{}),5000);
})();
</script>`;
}

function userListHtml(base: string, user: userStore.User): string {
  return page({ title: 'AI 对话', base, active: 'admin', user, bodyClass: 'agent-workspace-page', body: `<div class="agent-workspace">${userSidebarHtml()}
<main class="agent-workspace-main"><h1>AI 对话</h1><p class="muted">从左侧选择 Agent，或创建一个 Agent 开始对话。</p></main></div>` });
}

function userConversationHtml(base: string, agent: Record<string, unknown>, user: userStore.User): string {
  return page({ title: `与 ${String(agent.name)} 对话`, base, active: 'admin', user, bodyClass: 'agent-conversation agent-workspace-page', body: `<div class="agent-workspace">${userSidebarHtml(String(agent.id))}
<main class="agent-workspace-main"><h1>${esc(agent.name)}</h1><p>${esc(agent.description)}</p>
<form id="task" class="card"><label for="content">任务内容</label><textarea id="content" rows="5" maxlength="20000" required></textarea><button class="btn" type="submit">生成任务链接</button><p id="status" class="muted" role="status"></p></form><h2>我的任务</h2><div id="tasks" class="empty">加载中…</div>
<script>
(()=>{
const id=${JSON.stringify(String(agent.id))}, box=document.getElementById('tasks'), status=document.getElementById('status');
async function load(){const r=await fetch('/api/user/agents/'+encodeURIComponent(id)+'/tasks');if(!r.ok){box.textContent='加载失败';return;}const xs=await r.json();box.replaceChildren();if(!xs.length){box.className='empty';box.textContent='暂无任务';return;}box.className='';for(const t of xs){const c=document.createElement('div');c.className='card';c.innerHTML='<b>'+t.status+'</b><p></p>'+(t.result?'<details><summary>查看回报</summary><pre></pre></details>':'');c.querySelector('p').textContent=t.content;c.querySelector('pre')?.append(document.createTextNode(t.result||''));box.append(c);}}
document.getElementById('task').addEventListener('submit',async e=>{e.preventDefault();status.textContent='提交中…';const r=await fetch('/api/user/agents/'+encodeURIComponent(id)+'/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:document.getElementById('content').value})});const d=await r.json();if(!r.ok){status.textContent=d.error||'提交失败';return;}status.textContent='任务已生成：'+d.url;document.getElementById('content').value='';load();});load();
})();
</script></main></div>` });
}

export function createAgentRouter(): Router {
  const router = Router();
  router.post('/admin/api/client-errors', adminOnly, requireSameOrigin, (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now(); const key = `client:${ip}`; const old = reportAttempts.get(key);
    if (!old || old.until <= now) reportAttempts.set(key, { count: 1, until: now + 60_000 });
    else if (++old.count > 10) { res.status(204).end(); return; }
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const clip = (v: unknown, n: number) => String(v ?? '').slice(0, n);
    console.error('[browser-js-error]', JSON.stringify({ message: clip(body.message, 500), source: clip(body.source, 300), line: Number(body.line) || 0, column: Number(body.column) || 0, stack: clip(body.stack, 2000), url: clip(body.url, 500), ip }));
    res.status(204).end();
  });

  router.get('/api/templates', requireDb, wrap(async (req, res) => {
    const ownerId = templateOwner(req);
    if (!ownerId) { res.status(403).json({ error: '模板权限不足' }); return; }
    const rows = await AgentTemplateModel.findAll({ where: { ownerId }, order: [['updatedAt', 'DESC']] });
    res.json(rows.map(templateJson));
  }));
  router.post('/api/templates', requireSameOrigin, requireDb, wrap(async (req, res) => {
    const ownerId = templateOwner(req);
    if (!ownerId) { res.status(403).json({ error: '模板权限不足' }); return; }
    const name = cleanText(req.body?.name, 80), content = cleanText(req.body?.content, 20_000);
    if (!name || !content) { res.status(400).json({ error: '模板名称和内容不能为空' }); return; }
    const now = new Date().toISOString();
    const model = await AgentTemplateModel.create({ id: randomUUID(), ownerId, name, content: safeTaskContent(content), createdAt: now, updatedAt: now });
    res.status(201).json(templateJson(model));
  }));
  router.patch('/api/templates/:id', requireSameOrigin, requireDb, wrap(async (req, res) => {
    const ownerId = templateOwner(req);
    if (!ownerId) { res.status(403).json({ error: '模板权限不足' }); return; }
    const model = await AgentTemplateModel.findOne({ where: { id: req.params.id, ownerId } });
    if (!model) { res.status(404).json({ error: '模板不存在' }); return; }
    const name = cleanText(req.body?.name, 80), content = cleanText(req.body?.content, 20_000);
    if (!name || !content) { res.status(400).json({ error: '模板名称和内容不能为空' }); return; }
    await model.update({ name, content: safeTaskContent(content), updatedAt: new Date().toISOString() });
    res.json(templateJson(model));
  }));
  router.delete('/api/templates/:id', requireSameOrigin, requireDb, wrap(async (req, res) => {
    const ownerId = templateOwner(req);
    if (!ownerId) { res.status(403).json({ error: '模板权限不足' }); return; }
    const deleted = await AgentTemplateModel.destroy({ where: { id: req.params.id, ownerId } });
    if (!deleted) { res.status(404).json({ error: '模板不存在' }); return; }
    res.json({ ok: true, id: req.params.id });
  }));

  router.use(['/agents', '/api/user/agents'], (_req, res, next) => { res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store'); next(); });
  router.get('/agents', requireDb, (req, res) => { const user = userAi(req); if (!user) { res.status(403).type('html').send('需要管理员授予 AI 对话权限'); return; } res.type('html').send(userListHtml(deriveBase(req), user)); });
  router.get('/agents/:id', requireDb, wrap(async (req, res) => { const user = userAi(req); if (!user) { res.status(403).type('text').send('需要管理员授予 AI 对话权限'); return; } const agent = await visibleAgent(req.params.id, user.id); if (!agent) { res.status(404).type('text').send('Agent 不存在'); return; } res.type('html').send(userConversationHtml(deriveBase(req), row(agent), user)); }));
  router.get('/api/user/agents', requireDb, wrap(async (req, res) => { const user = userAi(req); if (!user) { res.status(403).json({ error: 'AI 对话权限不足' }); return; } const agents = await AgentModel.findAll({ where: { [Op.or]: [{ createdBy: 'admin' }, { createdBy: user.id }] } }); const ids=agents.map(a => String(a.get('id'))); const times = await lastTaskTimes(ids); const reports=await lastReportTimes(ids, user.id); const data = agents.map(a => ({ ...row(a), createdAt: String(a.get('createdAt')), lastActivityAt: times.get(String(a.get('id'))) || null, lastReportAt: reports.get(String(a.get('id'))) || null })); data.sort((a, b) => String(b.lastActivityAt || b.createdAt || '').localeCompare(String(a.lastActivityAt || a.createdAt || ''))); res.json(data); }));
  router.post('/api/user/agents', requireSameOrigin, requireDb, wrap(async (req, res) => {
    const user = userAi(req);
    if (!user) { res.status(403).json({ error: 'AI 对话权限不足' }); return; }
    const name = cleanText(req.body?.name, 100);
    const description = req.body?.description === undefined || req.body?.description === '' ? '' : cleanText(req.body.description, 2000);
    if (!name || description === null) { res.status(400).json({ error: '名称必填且不超过 100 字，描述不超过 2000 字' }); return; }
    const agent = await AgentModel.create({ id: randomUUID(), name, description, createdBy: user.id, createdAt: new Date().toISOString() });
    res.status(201).json(row(agent));
  }));
  router.get('/api/user/agents/:id/tasks', requireDb, wrap(async (req, res) => { const user = userAi(req); if (!user) { res.status(403).json({ error: 'AI 对话权限不足' }); return; } if (!(await visibleAgent(req.params.id, user.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; } const tasks = await AgentTaskModel.findAll({ where: { agentId: req.params.id, createdBy: user.id }, order: [['createdAt', 'ASC']] }); res.json(tasks.map(t => { const d=row(t); return { id:d.id, content:d.content, status:d.status, result:d.result, createdAt:d.createdAt }; })); }));
  router.post('/api/user/agents/:id/tasks', requireSameOrigin, requireDb, wrap(async (req, res) => { const user = userAi(req); if (!user) { res.status(403).json({ error: 'AI 对话权限不足' }); return; } if (!(await visibleAgent(req.params.id, user.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; } const content=cleanText(req.body?.content, 20_000); if (!content) { res.status(400).json({ error: '任务内容必填且不超过 20000 字' }); return; } const id=randomUUID(), tokenExpiresAt=new Date(Date.now()+TASK_TTL_MS).toISOString(), createdAt=new Date().toISOString(); await AgentTaskModel.create({ id, agentId:req.params.id, createdBy:user.id, content:safeTaskContent(content), tokenExpiresAt, status:'pending', result:null, reportedAt:null, reportSource:null, createdAt }); const url=`${linkBase(req)}/api/tasks/${tokenFor(id, tokenExpiresAt)}`; publishAgentTask(req.params.id,{taskId:id,url,createdAt,expiresAt:tokenExpiresAt}); res.status(201).json({taskId:id,url,expiresAt:tokenExpiresAt}); }));
  router.use(['/admin/agents', '/admin/api/agents', '/api/tasks', '/api/agents'], (_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/admin/agents', adminOnly, requireDb, (req, res) => res.type('html').send(listHtml(deriveBase(req))));
  router.get('/admin/agents/:id', adminOnly, requireDb, wrap(async (req, res) => {
    const agent = await AgentModel.findByPk(req.params.id);
    if (!agent) { res.status(404).type('text').send('Agent 不存在'); return; }
    res.type('html').send(conversationHtml(deriveBase(req), row(agent)));
  }));

  router.get('/admin/api/agents', adminOnly, requireDb, wrap(async (_req, res) => {
    const agents = await AgentModel.findAll(); const times = await lastTaskTimes(agents.map(a => String(a.get('id')))); const reports = await lastReportTimes(agents.map(a => String(a.get('id'))));
    const data = agents.map(a => ({ ...row(a), createdAt: String(a.get('createdAt')), lastActivityAt: times.get(String(a.get('id'))) || null, lastReportAt: reports.get(String(a.get('id'))) || null, pollUrl: `${deriveBase(_req)}/api/agents/${a.get('id')}/tasks/poll`, pollToken: pollTokenFor(String(a.get('id'))) }));
    data.sort((a, b) => String(b.lastActivityAt || b.createdAt || '').localeCompare(String(a.lastActivityAt || a.createdAt || ''))); res.json(data);
  }));
  router.post('/admin/api/agents', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    const name = cleanText(req.body?.name, 100);
    const description = req.body?.description === undefined || req.body?.description === '' ? '' : cleanText(req.body.description, 2000);
    if (!name || description === null) { res.status(400).json({ error: '名称必填且不超过 100 字，描述不超过 2000 字' }); return; }
    const agent = await AgentModel.create({ id: randomUUID(), name, description, createdBy: 'admin', createdAt: new Date().toISOString() });
    res.status(201).json(row(agent));
  }));
  router.delete('/admin/api/agents/:id', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    const agent = await AgentModel.findByPk(req.params.id);
    if (!agent) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const tasks = await AgentTaskModel.findAll({ where: { agentId: req.params.id }, attributes: ['id'] });
    for (const task of tasks) deleteAttachmentMeta(String(task.get('id')));
    await AgentTaskModel.destroy({ where: { agentId: req.params.id } });
    await AgentAutomationModel.destroy({ where: { agentId: req.params.id } });
    await agent.destroy();
    res.json({ ok: true, id: req.params.id });
  }));

  router.get('/admin/api/agents/:id/tasks', adminOnly, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const tasks = await AgentTaskModel.findAll({ where: { agentId: req.params.id }, order: [['createdAt', 'ASC']] });
    res.json(tasks.map(t => { const d = row(t); const token = tokenFor(String(d.id), String(d.tokenExpiresAt)); const uploadCommand = /^(?:curl|sh -c)\s[\s\S]*--upload-file/.test(String(d.content)); return { ...d, contentHtml: taskContentWithAttachmentUrls(String(d.content), String(d.id), token, req), uploadCommand: uploadCommand ? String(d.content) : null, attachments: attachmentMeta(String(d.id)).map(({ name, type, size, path: stored }) => ({ name, type, size, url: `${linkBase(req)}/admin/api/tasks/${d.id}/attachments/${encodeURIComponent(stored)}` })), url: `${linkBase(req)}/api/tasks/${token}`, resultHtml: d.result === null ? null : safeMarkdown(String(d.result)) }; }));
  }));
  router.get('/admin/api/agents/:id/automation', adminOnly, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    res.json(await automationFor(req.params.id));
  }));
  router.post('/admin/api/agents/:id/automation/start', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const current = await automationFor(req.params.id);
    if (current.state !== 'off') { res.status(409).json({ error: '自动任务已启动或正在启动' }); return; }
    const taskSince = new Date().toISOString();
    const id = randomUUID(), tokenExpiresAt = new Date(Date.now() + TASK_TTL_MS).toISOString();
    const pollUrl = `${linkBase(req)}/api/agents/${req.params.id}/tasks/poll`;
    const content = `启动此 Agent 的自动任务。请在你的运行环境使用自有定时器或 WebSocket 客户端，通过网络访问 ${pollUrl}，请求头 X-Agent-Token: ${pollTokenFor(req.params.id)}。仅处理返回的该 Agent 任务，读取每条任务的 url，并按其 report.url 回报。必须在当前 Agent 上下文直接完成任务，不要启动子 Agent 或委托其它执行器。首次自动任务成功运行后，请回报本任务：已启动自动任务。以后遇到停止自动任务的任务，请先回报该停止任务，再关闭你自己的定时器或推送连接。`;
    await AgentTaskModel.create({ id, agentId: req.params.id, content: safeTaskContent(content), tokenExpiresAt, status: 'pending', result: null, reportedAt: null, reportSource: null, createdAt: taskSince });
    await AgentAutomationModel.upsert({ agentId: req.params.id, state: 'starting', controlTaskId: id, taskSince, updatedAt: taskSince });
    const url = `${linkBase(req)}/api/tasks/${tokenFor(id, tokenExpiresAt)}`;
    publishAgentTask(req.params.id, { taskId: id, url, createdAt: taskSince, expiresAt: tokenExpiresAt, control: 'starting' });
    res.status(201).json({ state: 'starting', taskId: id, url });
  }));
  router.post('/admin/api/agents/:id/automation/stop', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const current = await automationFor(req.params.id);
    if (current.state !== 'on' && current.state !== 'starting') { res.status(409).json({ error: '自动任务尚未启动或正在停止' }); return; }
    const id = randomUUID(), tokenExpiresAt = new Date(Date.now() + TASK_TTL_MS).toISOString();
    await AgentTaskModel.create({ id, agentId: req.params.id, content: '停止自动任务：请先回报本任务“已停止自动轮询”，然后关闭此 Agent 的定时轮询任务。不要停止其它 Agent 的轮询。', tokenExpiresAt, status: 'pending', result: null, reportedAt: null, reportSource: null, createdAt: new Date().toISOString() });
    await AgentAutomationModel.upsert({ agentId: req.params.id, state: 'stopping', controlTaskId: id, taskSince: current.taskSince, updatedAt: new Date().toISOString() });
    const url = `${linkBase(req)}/api/tasks/${tokenFor(id, tokenExpiresAt)}`;
    publishAgentTask(req.params.id, { taskId: id, url, createdAt: new Date().toISOString(), expiresAt: tokenExpiresAt, control: 'stopping' });
    res.status(201).json({ state: 'stopping', taskId: id, url });
  }));
  router.get('/api/agents/:id/tasks/poll', requireDb, wrap(async (req, res) => {
    if (!pollTokenMatches(req, req.params.id)) { res.status(401).json({ error: 'Agent 轮询凭证无效' }); return; }
    const agent = await AgentModel.findByPk(req.params.id);
    if (!agent) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const automation = await automationFor(req.params.id);
    const cutoff = automation.taskSince || undefined;
    const tasks = await AgentTaskModel.findAll({ where: { agentId: req.params.id, status: 'pending' }, order: [['createdAt', 'ASC']] });
    res.json({ agent: { id: agent.get('id'), name: agent.get('name') }, tasks: tasks.map(t => row(t)).filter(d => (!cutoff || String(d.createdAt) >= cutoff) && Date.parse(String(d.tokenExpiresAt)) > Date.now()).map(d => { const token = tokenFor(String(d.id), String(d.tokenExpiresAt)); return { taskId: d.id, url: `${linkBase(req)}/api/tasks/${token}`, createdAt: d.createdAt, expiresAt: d.tokenExpiresAt, control: automation.controlTaskId === d.id ? automation.state : null }; }) });
  }));
  router.post('/admin/api/agents/:id/tasks', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const attachmentsInput = req.body?.attachments;
    const content = cleanText(req.body?.content, 20_000) || (Array.isArray(attachmentsInput) && attachmentsInput.length ? '<p>（见附件）</p>' : null);
    if (!content) { res.status(400).json({ error: '任务内容必填且不超过 20000 字' }); return; }
    cleanupAttachments();
    const id = randomUUID(), tokenExpiresAt = new Date(Date.now() + TASK_TTL_MS).toISOString();
    let attachments: AttachmentMeta[];
    try { attachments = writeAttachmentMeta(id, attachmentsInput); } catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : '附件无效' }); return; }
    await AgentTaskModel.create({ id, agentId: req.params.id, content: safeTaskContent(content), tokenExpiresAt, status: 'pending', result: null, reportedAt: null, reportSource: null, createdAt: new Date().toISOString() });
    const token = tokenFor(id, tokenExpiresAt);
    const url = `${linkBase(req)}/api/tasks/${token}`;
    publishAgentTask(req.params.id, { taskId: id, url, createdAt: new Date().toISOString(), expiresAt: tokenExpiresAt });
    res.status(201).json({ taskId: id, url, expiresAt: tokenExpiresAt, attachments: attachments.map(({ name, type, size }) => ({ name, type, size })) });
  }));

  router.post('/admin/api/agents/:id/upload-tasks', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    if (!(await AgentModel.findByPk(req.params.id))) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const id = randomUUID(), tokenExpiresAt = new Date(Date.now() + TASK_TTL_MS).toISOString();
    const token = tokenFor(id, tokenExpiresAt);
    const uploadUrl = `${linkBase(req)}/api/tasks/${token}/upload`;
    const command = `sh -c 'f="$1"; curl -fsS -X POST "${uploadUrl}" -H "Content-Type: application/octet-stream" -H "X-File-Name: $(basename "$f")" --upload-file "$f"' _ `;
    const createdAt = new Date().toISOString();
    await AgentTaskModel.create({ id, agentId: req.params.id, content: command, tokenExpiresAt, status: 'pending', result: null, reportedAt: null, reportSource: null, createdAt });
    publishAgentTask(req.params.id, { taskId: id, url: `${linkBase(req)}/api/tasks/${token}`, createdAt, expiresAt: tokenExpiresAt });
    res.status(201).json({ taskId: id, url: `${linkBase(req)}/api/tasks/${token}`, uploadUrl, command, expiresAt: tokenExpiresAt });
  }));

  router.patch('/admin/api/tasks/:id', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    const content = cleanText(req.body?.content, 20_000);
    if (!content) { res.status(400).json({ error: '任务内容必填且不超过 20000 字' }); return; }
    const task = await AgentTaskModel.findByPk(req.params.id);
    if (!task) { res.status(404).json({ error: '任务不存在' }); return; }
    const tokenExpiresAt = new Date(Date.now() + TASK_TTL_MS).toISOString();
    await task.update({ content: safeTaskContent(content), tokenExpiresAt, status: 'pending', result: null, reportedAt: null, reportSource: null });
    const url = `${linkBase(req)}/api/tasks/${tokenFor(req.params.id, tokenExpiresAt)}`;
    res.json({ taskId: req.params.id, url, expiresAt: tokenExpiresAt });
  }));

  router.delete('/admin/api/tasks/:id', adminOnly, requireSameOrigin, requireDb, wrap(async (req, res) => {
    const task = await AgentTaskModel.findByPk(req.params.id);
    if (!task) { res.status(404).json({ error: '任务不存在' }); return; }
    deleteAttachmentMeta(req.params.id);
    await task.destroy();
    res.json({ ok: true, taskId: req.params.id });
  }));

  router.get('/admin/api/tasks/:id/attachments/:file', adminOnly, requireDb, (req, res) => {
    const meta = attachmentMeta(req.params.id).find(a => a.path === req.params.file);
    if (!meta) { res.status(404).json({ error: '附件不存在或已过期' }); return; }
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
    res.type(meta.type).sendFile(path.join(ATTACHMENT_DIR, meta.path));
  });

  router.get('/api/tasks/:token', requireDb, wrap(async (req, res) => {
    const task = await taskFromToken(req.params.token);
    if (!task) { res.status(403).json({ error: '任务凭证无效或已过期' }); return; }
    const agent = await AgentModel.findByPk(String(task.agentId));
    if (!agent) { res.status(404).json({ error: 'Agent 不存在' }); return; }
    const url = `${linkBase(req)}/api/tasks/${req.params.token}/report`;
    const attachments = attachmentMeta(String(task.id)).map(({ name, type, size, path: stored }) => ({ name, type, size, url: `${linkBase(req)}/api/tasks/${req.params.token}/attachments/${encodeURIComponent(stored)}` }));
    res.json({ taskId: task.id, agent: { id: agent.get('id'), name: agent.get('name'), description: agent.get('description') }, content: taskContentWithAttachmentUrls(String(task.content), String(task.id), req.params.token, req), attachments, status: task.status, expiresAt: task.tokenExpiresAt, report: { url, method: 'POST', contentType: 'application/json', body: { result: 'Markdown 格式的任务结果' }, rule: '首次回报生效；相同内容重复提交幂等，不同内容返回 409。凭证已包含在 URL 中，7 天后失效。' } });
  }));
  router.get('/api/tasks/:token/attachments/:file', requireDb, wrap(async (req, res) => {
    const task = await taskFromToken(req.params.token);
    if (!task) { res.status(403).json({ error: '任务凭证无效或已过期' }); return; }
    const meta = attachmentMeta(String(task.id)).find(a => a.path === req.params.file);
    if (!meta) { res.status(404).json({ error: '附件不存在或已过期' }); return; }
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
    res.type(meta.type).sendFile(path.join(ATTACHMENT_DIR, meta.path));
  }));
  router.post('/api/tasks/:token/upload', express.raw({ type: '*/*', limit: `${MAX_ATTACHMENT_BYTES}b` }), requireDb, wrap(async (req, res) => {
    const task = await taskFromToken(req.params.token);
    if (!task) { res.status(403).json({ error: '任务凭证无效或已过期' }); return; }
    if (task.status !== 'pending') { res.status(409).json({ error: '任务已经完成或已被处理' }); return; }
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let item: AttachmentMeta;
    try { item = saveUploadedFile(String(task.id), buffer, String(req.headers['x-file-name'] || 'uploaded-file'), String(req.headers['content-type'] || 'application/octet-stream')); } catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : '文件无效' }); return; }
    const reportedAt = new Date().toISOString();
    const result = `文件已上传：${item.name}（${item.size} bytes）`;
    await AgentTaskModel.update({ status: 'reported', result, reportedAt, reportSource: req.ip || 'unknown' }, { where: { id: task.id, status: 'pending' } });
    res.json({ ok: true, taskId: task.id, status: 'reported', result, attachment: { name: item.name, type: item.type, size: item.size, url: `${linkBase(req)}/api/tasks/${req.params.token}/attachments/${encodeURIComponent(item.path)}` } });
  }));
  router.post('/api/tasks/:token/report', requireSameOrigin, requireDb, wrap(async (req, res) => {
    if (rateLimited(req)) { res.status(429).json({ error: '回报过于频繁' }); return; }
    const task = await taskFromToken(req.params.token);
    if (!task) { res.status(403).json({ error: '任务凭证无效或已过期' }); return; }
    const result = cleanText(req.body?.result, MAX_REPORT);
    if (!result) { res.status(400).json({ error: 'result 必填且不超过 50000 字' }); return; }
    const reportedAt = new Date().toISOString();
    const [updated] = await AgentTaskModel.update({ status: 'reported', result, reportedAt, reportSource: req.ip || 'unknown' }, { where: { id: task.id, status: 'pending' } });
    if (!updated) {
      const current = await AgentTaskModel.findByPk(String(task.id));
      if (current?.get('result') === result) { res.json({ ok: true, taskId: task.id, idempotent: true }); return; }
      res.status(409).json({ error: '任务已有不同回报' }); return;
    }
    const automation = await automationFor(String(task.agentId));
    if (automation.controlTaskId === task.id) {
      const next = automation.state === 'starting' ? 'on' : automation.state === 'stopping' ? 'off' : null;
      if (next) await AgentAutomationModel.update({ state: next, controlTaskId: null, taskSince: automation.taskSince, updatedAt: reportedAt }, { where: { agentId: task.agentId, controlTaskId: task.id, state: automation.state } });
    }
    res.json({ ok: true, taskId: task.id, reportedAt });
  }));
  return router;
}
