import { config } from './config.js';

const $ = (id) => document.getElementById(id);
const fields = (form) => form.elements;
const statusNames = { pending: 'รอพิจารณา', approved: 'อนุมัติ', rejected: 'ปฏิเสธ' };
const roleNames = { student: 'นักเรียน', teacher: 'อาจารย์', admin: 'เจ้าหน้าที่' };
const leaveNames = { sick: 'ลาป่วย', personal: 'ลากิจ' };
const dateFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeZone: 'Asia/Bangkok' });
const timeFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' });
const pageSize = 15;
let client;
let profile;
let rooms = [];
let page = 0;
let listVersion = 0;
let authVersion = 0;
let reviewId;
let submissionId;

function notice(message = '', error = false) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
  $('notice').classList.toggle('error', error);
}

function result({ data, error }) {
  if (error) throw Error(error.message);
  return data;
}

function node(tag, text, css) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (css) element.className = css;
  return element;
}

function optionList(select, first, items) {
  select.replaceChildren(new Option(first, ''), ...items.map(([value, text]) => new Option(text, value)));
}

async function busy(button, action, showError = (error) => notice(error.message, true)) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
}

function submit(formId, action, showError) {
  $(formId).addEventListener('submit', (event) => {
    event.preventDefault();
    void busy(event.submitter, () => action(fields(event.currentTarget || $(formId))), showError);
  });
}

async function showSession(session, version) {
  ++listVersion;
  profile = null;
  submissionId = null;
  $('submit-leave').reset();
  $('review-dialog').close();
  $('workspace').hidden = true;
  $('logout').hidden = !session;
  $('identity').textContent = 'บริการสำหรับนักเรียนและบุคลากร';
  $('login-view').hidden = Boolean(session);
  if (!session) return;
  if (!/^[^@\s]+@northbkk\.ac\.th$/i.test(session.user.email ?? '')) {
    notice('กรุณาออกจากระบบแล้วเลือกบัญชี @northbkk.ac.th', true);
    return;
  }
  notice('กำลังโหลดบัญชี…');
  const readProfile = async () =>
    result(await client.from('profiles').select('*').eq('id', session.user.id).maybeSingle());
  let account = await readProfile();
  if (version !== authVersion) return;
  if (!account) {
    result(await client.rpc('register_school_student'));
    account = await readProfile();
  }
  if (version !== authVersion) return;
  if (!account?.active) {
    notice('บัญชียังไม่ได้เปิดใช้งาน กรุณาติดต่อเจ้าหน้าที่โรงเรียน', true);
    return;
  }
  profile = account;
  const availableRooms = result(await client.from('classrooms').select('*').order('name'));
  if (version !== authVersion) return;
  rooms = availableRooms;
  const roomChoices = rooms.map(({ id, name }) => [id, name]);
  $('identity').textContent = account.full_name + ' · ' + roleNames[account.role];
  $('submit-view').hidden = account.role !== 'student' || account.classroom_id === null;
  $('admin-view').hidden = account.role !== 'admin';
  $('list-title').closest('section').hidden = account.role === 'admin';
  $('manage-room').hidden = true;
  $('room-filter').hidden = account.role === 'student';
  $('list-title').textContent = account.role === 'student' ? 'ประวัติใบลาของฉัน' : 'รายการใบลา';
  $('filter').reset();
  optionList(fields($('filter')).room, 'ทุกห้อง', roomChoices);
  $('records').replaceChildren();
  $('workspace').hidden = false;
  if (account.role === 'admin') {
    notice();
    await loadAdmin();
    return;
  }
  if (version !== authVersion) return;
  page = 0;
  notice(account.role === 'student' && account.classroom_id === null
    ? 'ลงทะเบียนด้วยบัญชีโรงเรียนแล้ว กรุณารอเจ้าหน้าที่จัดห้องเรียนก่อนยื่นใบลา'
    : '');
  await loadRecords();
}

async function loadRecords() {
  const version = ++listVersion;
  const filter = new FormData($('filter'));
  let query = client.from('leave_requests').select('*', { count: 'exact' })
    .order('created_at', { ascending: false }).order('id', { ascending: false })
    .range(page * pageSize, (page + 1) * pageSize - 1);
  if (filter.get('status')) query = query.eq('status', filter.get('status'));
  if (filter.get('room')) query = query.eq('classroom_id', filter.get('room'));
  if (filter.get('from')) query = query.gte('end_on', filter.get('from'));
  if (filter.get('to')) query = query.lte('start_on', filter.get('to'));
  const response = await query;
  if (version !== listVersion) return;
  const rows = result(response);
  if (!rows.length && page > 0) {
    page -= 1;
    await loadRecords();
    return;
  }
  $('records').replaceChildren(...rows.map(record));
  if (!rows.length) $('records').append(node('p', 'ไม่พบใบลาในช่วงที่เลือก', 'muted'));
  $('prev').disabled = page === 0;
  $('next').disabled = (page + 1) * pageSize >= response.count;
  $('page').textContent = 'หน้า ' + (page + 1) + ' · ' + response.count + ' รายการ';
}

function record(row) {
  const article = node('article', '', 'record');
  const title = node('div', '', 'record-header');
  const room = rooms.find(({ id }) => id === row.classroom_id);
  title.append(node('strong', row.student_name + ' · ' + leaveNames[row.kind]),
    node('span', statusNames[row.status], 'badge ' + row.status));
  article.append(title, node('p', [
    room?.name,
    dateFormat.formatRange(new Date(row.start_on), new Date(row.end_on)),
    'ส่งเมื่อ ' + timeFormat.format(new Date(row.created_at)),
  ].filter(Boolean).join(' · '), 'muted'), node('p', row.reason));
  if (row.reviewed_at) {
    article.append(node('p', 'พิจารณาโดย ' + row.reviewer_name + ' · ' +
      timeFormat.format(new Date(row.reviewed_at)), 'muted'));
  }
  if (row.review_note) article.append(node('p', 'หมายเหตุ ' + row.review_note));
  const actions = node('div', '', 'actions');
  if (row.has_attachment) {
    const download = node('button', 'ดาวน์โหลดเอกสาร', 'secondary');
    download.type = 'button';
    download.onclick = () => void busy(download, () => downloadFile(row.id));
    actions.append(download);
  }
  if (profile.role !== 'student' && row.status === 'pending') {
    const review = node('button', 'พิจารณา');
    review.type = 'button';
    review.onclick = () => openReview(row);
    actions.append(review);
  }
  if (actions.childElementCount) article.append(actions);
  return article;
}

async function downloadFile(id) {
  const file = result(await client.from('leave_files').select('content,content_type').eq('leave_id', id).single());
  const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'application/pdf': 'pdf' };
  const pairs = file.content.slice(2).match(/../g);
  const bytes = Uint8Array.from(pairs, (pair) => Number.parseInt(pair, 16));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'leave-' + id + '.' + extensions[file.content_type];
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function openReview(row) {
  reviewId = row.id;
  $('review').reset();
  syncReviewNote();
  $('review-student').textContent = row.student_name + ' · ' + leaveNames[row.kind];
  $('review-error').hidden = true;
  $('review-dialog').showModal();
}

function syncReviewNote() {
  const form = fields($('review'));
  form.note.required = form.decision.value === 'rejected';
  $('review-required').textContent = form.note.required ? '(จำเป็น)' : '(ถ้ามี)';
}

async function loadAdmin() {
  const version = authVersion;
  const [roomList, people] = await Promise.all([
    client.from('classrooms').select('*').order('name'),
    client.from('profiles').select('*').order('full_name'),
  ]);
  if (version !== authVersion) return;
  rooms = result(roomList);
  const profiles = result(people);
  const roomChoices = rooms.map(({ id, name }) => [id, name]);
  const selection = fields($('filter')).room.value;
  optionList(fields($('filter')).room, 'ทุกห้อง', roomChoices);
  fields($('filter')).room.value = selection;
  const roomForm = fields($('manage-room'));
  optionList(roomForm.id, 'เพิ่มห้องใหม่', roomChoices);
  optionList(roomForm.teacher, 'ยังไม่กำหนด', profiles.filter((person) =>
    person.active && person.role === 'teacher').map(({ id, full_name }) => [id, full_name]));
  optionList(fields($('manage-user')).room, 'เลือกห้อง', roomChoices);
  $('directory').replaceChildren(...profiles.map((person) => node('li',
    person.full_name + ' · ' + roleNames[person.role] + (person.active ? '' : ' · ปิดใช้งาน'))));
  syncRoom();
}

function syncRoom() {
  const form = fields($('manage-room'));
  const room = rooms.find(({ id }) => String(id) === form.id.value);
  form.name.value = room?.name ?? '';
  form.teacher.value = room?.teacher_id ?? '';
}

function syncUserRoom() {
  const form = fields($('manage-user'));
  $('user-room').hidden = form.role.value !== 'student';
  form.room.required = form.role.value === 'student';
}

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error('อ่านเอกสารแนบไม่สำเร็จ'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

$('google-login').onclick = () => void busy($('google-login'), async () => {
  result(await client.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: new URL('./', window.location.href).href,
      queryParams: { hd: 'northbkk.ac.th', prompt: 'select_account' },
    },
  }));
});
$('logout').onclick = () => void busy($('logout'), async () => {
  result(await client.auth.signOut({ scope: 'local' }));
});

$('submit-leave').oninput = () => { submissionId = null; };
submit('submit-leave', async (form) => {
  if (form.to.value < form.from.value) throw Error('วันลาวันสุดท้ายต้องตรงกับหรืออยู่หลังวันที่เริ่มลา');
  const file = form.attachment.files[0];
  if (file && (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.type) ||
    file.size < 1 || file.size > 2097152)) throw Error('เลือก PDF, JPG หรือ PNG ขนาดไม่เกิน 2 MB');
  const request = {
    request_id: submissionId ??= crypto.randomUUID(),
    leave_kind: form.kind.value,
    from_date: form.from.value,
    to_date: form.to.value,
    details: form.reason.value.trim(),
    file_type: file?.type ?? null,
    file_base64: null,
  };
  const controls = Array.from(form).filter((control) => !control.disabled);
  controls.forEach((control) => { control.disabled = true; });
  try {
    request.file_base64 = file ? await encodeFile(file) : null;
    result(await client.rpc('submit_leave', request));
    $('submit-leave').reset();
    submissionId = null;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
  }
  $('filter').reset();
  page = 0;
  notice('ส่งใบลาเรียบร้อย');
  await loadRecords();
});

submit('filter', async (form) => {
  if (form.from.value && form.to.value && form.to.value < form.from.value) throw Error('ตรวจสอบช่วงวันที่ค้นหา');
  page = 0;
  notice();
  await loadRecords();
});
for (const [id, offset] of [['prev', -1], ['next', 1]]) {
  $(id).onclick = async () => {
    page = Math.max(0, page + offset);
    try {
      await loadRecords();
    } catch (error) {
      page = Math.max(0, page - offset);
      notice(error.message, true);
    }
  };
}

$('close-review').onclick = () => $('review-dialog').close();
fields($('review')).decision.onchange = syncReviewNote;
submit('review', async (form) => {
  result(await client.rpc('review_leave', { request_id: reviewId, decision: form.decision.value, note: form.note.value }));
  $('review-dialog').close();
  notice('บันทึกผลพิจารณาแล้ว');
  try { await loadRecords(); } catch (error) { notice(error.message, true); }
}, (error) => {
  $('review-error').textContent = error.message;
  $('review-error').hidden = false;
});

fields($('manage-room')).id.onchange = syncRoom;
fields($('manage-user')).role.onchange = syncUserRoom;
syncUserRoom();
submit('manage-room', async (form) => {
  result(await client.rpc('save_classroom', {
    room_id: form.id.value || null, room_name: form.name.value, assigned_teacher: form.teacher.value || null,
  }));
  notice('บันทึกห้องเรียนแล้ว');
  await loadAdmin();
  await loadRecords();
});
submit('manage-user', async (form) => {
  result(await client.rpc('save_profile', {
    account_email: form.email.value, display_name: form.name.value, account_role: form.role.value,
    room_id: form.role.value === 'student' ? form.room.value : null, enabled: form.active.checked,
  }));
  $('manage-user').reset();
  syncUserRoom();
  notice('บันทึกบัญชีแล้ว');
  await loadAdmin();
});

async function start() {
  $('school').textContent = config.schoolName;
  document.title = config.schoolName;
  if (!config.supabaseUrl || !config.supabaseKey) {
    notice('ยังไม่ได้เชื่อมต่อฐานข้อมูล กรุณาตั้งค่า Supabase ในไฟล์ config.js ตามคู่มือติดตั้ง');
    return;
  }
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.89.0/+esm');
  client = createClient(config.supabaseUrl, config.supabaseKey);
  client.auth.onAuthStateChange((event, session) => {
    if (!['INITIAL_SESSION', 'SIGNED_IN', 'SIGNED_OUT'].includes(event)) return;
    if (event === 'SIGNED_IN' && profile?.id === session?.user.id) return;
    const version = ++authVersion;
    setTimeout(() => {
      if (version !== authVersion) return;
      if (!session) notice();
      void showSession(session, version).catch((error) => notice(error.message, true));
    }, 0);
  });
}

void start().catch(() => notice('เปิดระบบไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่อและไฟล์ config.js', true));
