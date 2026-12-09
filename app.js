import { config } from './config.js';

const $ = (id) => document.getElementById(id);
const fields = (form) => form.elements;
const statusNames = { pending: 'รอพิจารณา', approved: 'อนุมัติ', rejected: 'ปฏิเสธ' };
const roleNames = {
  admin: 'เจ้าหน้าที่', teacher: 'อาจารย์', student: 'นักเรียน',
};
const leaveNames = { sick: 'ลาป่วย', personal: 'ลากิจ' };
const dateFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeZone: 'Asia/Bangkok' });
const timeFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' });
const activityDateFormat = new Intl.DateTimeFormat('th-TH', {
  day: '2-digit', month: '2-digit', year: '2-digit', timeZone: 'Asia/Bangkok',
});
const pageSize = 15;
let client;
let profile;
let rooms = [];
let page = 0;
let accountPage = 0;
let activityPage = 0;
let accountListVersion = 0;
let accountSearchTimer;
let accountEditing = false;
let selectedAccount;
let signedInEmail = '';
let adminSection = 'accounts';
let activityVersion = 0;
let managedKind;
let managedItem;
const courseStudentMatches = new WeakMap();
let courseSort = 'quiet';
const activityLabels = { rooms: 'จัดการห้อง', subjects: 'จัดการรายวิชา' };
const itemLabels = { rooms: 'ห้อง', subjects: 'รายวิชา' };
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
  ++accountListVersion;
  ++activityVersion;
  clearTimeout(accountSearchTimer);
  $('account-dialog').close();
  $('tester-dialog').close();
  $('tester-picker').hidden = true;
  $('tester-picker').open = false;
  $('tester-directory').replaceChildren();
  setAddOptions(false);
  $('managed-dialog').close();
  $('student-course-dialog').close();
  profile = null;
  submissionId = null;
  $('submit-leave').reset();
  $('review-dialog').close();
  $('workspace').hidden = true;
  $('student-intake-view').hidden = true;
  $('student-courses').hidden = true;
  $('tester-view').hidden = true;
  $('logout').hidden = !session;
  $('admin-nav').hidden = true;
  $('identity').textContent = 'บริการสำหรับนักเรียนและบุคลากร';
  $('heading').textContent = 'ระบบลาโรงเรียน';
  $('login-view').hidden = Boolean(session);
  signedInEmail = session?.user.email?.toLowerCase() ?? '';
  if (!session) return;
  if (signedInEmail.endsWith('@tester.school-leave.invalid')) {
    const role = session.user.app_metadata.school_test_role;
    if (!['teacher', 'student'].includes(role)) {
      notice('บัญชีนี้ยังไม่ได้รับสิทธิ์ผู้ทดสอบ', true);
      return;
    }
    $('heading').textContent = role === 'teacher' ? 'หน้าอาจารย์' : 'หน้านักศึกษา';
    $('identity').textContent = (session.user.user_metadata.full_name || signedInEmail.split('@')[0]) + ' · ผู้ทดสอบ';
    $('tester-view').querySelector('h2').textContent = roleNames[role] + ' · ผู้ทดลอง';
    $('tester-view').hidden = false;
    notice();
    return;
  }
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
  $('identity').textContent = account.full_name + ' · ' + roleNames[account.role];
  if (account.role === 'student') {
    $('heading').textContent = 'หน้านักศึกษา';
    const studentIntake = result(await client.rpc('get_student_intake'));
    if (version !== authVersion) return;
    notice();
    if (!studentIntake) openStudentIntake();
    else await showStudentCourses(version);
    return;
  }
  const isAdmin = account.role === 'admin';
  if (!isAdmin) $('heading').textContent = 'หน้าอาจารย์';
  $('admin-view').hidden = false;
  $('admin-nav').hidden = false;
  $('workspace').hidden = false;
  $('teacher-access').hidden = isAdmin;
  $('teacher-access').textContent = signedInEmail + ' · ' + roleNames[account.role];
  $('account-picker').hidden = !isAdmin;
  $('account-add-control').hidden = !isAdmin;
  $('tester-picker').hidden = !isAdmin;
  $('show-archived-items').checked = false;
  await switchAdminSection('accounts');
  $('activity-sort').value = 'quiet';
  courseSort = 'quiet';
  syncCourseSort();
  accountPage = 0;
  $('account-picker').open = true;
  $('search-accounts').reset();
  $('directory').replaceChildren();
  notice();
  if (isAdmin) await loadAdmin();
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
  const listVersion = ++accountListVersion;
  const query = fields($('search-accounts')).query.value;
  const response = await client.rpc('list_school_accounts', {
    search_text: query, page_offset: accountPage * 20,
  });
  if (version !== authVersion || listVersion !== accountListVersion) return;
  const accounts = result(response);
  if (!accounts.length && accountPage > 0) {
    accountPage -= 1;
    await loadAdmin();
    return;
  }
  $('directory').replaceChildren(...accounts.slice(0, 20).map(accountChoice));
  if (!accounts.length) $('directory').append(node('p', 'ไม่พบชื่อ–นามสกุลที่ใกล้เคียง', 'muted'));
  $('account-prev').disabled = accountPage === 0;
  $('account-next').disabled = accounts.length < 21;
  $('account-page').textContent = String(accountPage + 1);
}

function accountChoice(account) {
  const choice = node('button', '', 'account-choice');
  choice.type = 'button';
  const status = !account.active ? 'ปิดใช้งาน' : account.waiting ? 'รอเข้าใช้ครั้งแรก' : 'เปิดใช้งาน';
  const name = [account.first_name, account.last_name].filter(Boolean).join(' ');
  choice.append(node('strong', name || account.email), node('span', account.email, 'account-email'),
    node('span', roleNames[account.role], 'badge'), node('small', status));
  choice.onclick = () => void busy(choice, () => openAccount(account));
  return choice;
}

async function openAccount(account) {
  const version = authVersion;
  const contact = account?.role === 'teacher'
    ? result(await client.rpc('get_teacher_contact', { account_email: account.email })) : null;
  if (version !== authVersion) return;
  accountEditing = Boolean(account);
  selectedAccount = account;
  $('account-rows').replaceChildren();
  $('account-error').hidden = true;
  $('add-account-row').hidden = accountEditing;
  const removal = $('remove-account');
  removal.hidden = !account;
  removal.disabled = account?.email === signedInEmail;
  removal.title = removal.disabled ? 'ลบบัญชีที่กำลังใช้งานอยู่ไม่ได้' : '';
  removal.textContent = account?.active ? 'ลบบัญชี' : 'คืนบัญชี';
  removal.classList.toggle('danger', Boolean(account?.active));
  removal.classList.toggle('secondary', !account?.active);
  $('account-edit-title').textContent = account ? 'แก้ไขบัญชี' : 'เพิ่มบัญชี';
  const row = appendAccountRow(account, contact);
  $('account-dialog').showModal();
  row.querySelector(account ? '[name=full_name]' : '[name=email]').focus();
}

function appendAccountRow(account, contact) {
  const row = $('account-row-template').content.firstElementChild.cloneNode(true);
  const email = row.querySelector('[name=email]');
  if (account) {
    email.value = account.email;
    email.readOnly = true;
    row.querySelector('[name=full_name]').value = [account.first_name, account.last_name].filter(Boolean).join(' ');
    row.querySelector('[name=role]').value = account.role;
  }
  row.querySelector('[name=phone]').value = contact?.phone ?? '';
  row.querySelector('[name=affiliation]').value = contact?.affiliation ?? '';
  const role = row.querySelector('[name=role]');
  role.onchange = () => syncTeacherFields(row);
  syncTeacherFields(row);
  row.querySelector('.remove-account-row').onclick = () => {
    row.remove();
    syncAccountRows();
    $('add-account-row').focus();
  };
  $('account-rows').append(row);
  syncAccountRows();
  return row;
}

function syncTeacherFields(row) {
  const isTeacher = row.querySelector('[name=role]').value === 'teacher';
  row.querySelector('.teacher-extras').setAttribute('aria-hidden', String(!isTeacher));
  for (const field of row.querySelectorAll('.teacher-extra-fields input')) {
    field.disabled = !isTeacher;
    field.required = isTeacher;
  }
}

function syncAccountRows() {
  const count = $('account-rows').childElementCount;
  $('add-account-row').disabled = count >= 25;
  for (const remove of $('account-rows').querySelectorAll('.remove-account-row')) {
    remove.hidden = count <= 1;
  }
}

function openStudentIntake() {
  const form = $('student-intake');
  form.reset();
  fields(form).email.value = signedInEmail;
  fields(form).full_name.value = profile.full_name;
  $('intake-error').hidden = true;
  $('student-intake-view').hidden = false;
  $('workspace').hidden = true;
  syncIntakeSchedule();
}

function syncIntakeSchedule() {
  const form = fields($('student-intake'));
  const other = form.schedule.value === 'other';
  $('schedule-other-field').hidden = !other;
  form.schedule_other.required = other;
}

async function showStudentCourses(version) {
  const courses = result(await client.rpc('student_course_rooms'));
  if (version !== authVersion) return;
  const list = $('student-course-list');
  list.replaceChildren(...courses.map((course) => {
    const row = node('div', '', 'activity-row');
    const enter = node('button', 'เข้าห้อง', 'secondary');
    enter.type = 'button';
    enter.onclick = () => void busy(enter, async () => {
      result(await client.rpc('student_course_rooms', { open_course: course.id }));
      if (version !== authVersion) return;
      $('student-course-title').textContent = course.course_name;
      $('student-course-room').textContent = course.room_name;
      $('student-course-dialog').showModal();
    });
    row.append(node('strong', course.course_name), node('span', course.room_name, 'muted'), enter);
    return row;
  }));
  $('student-courses').hidden = courses.length === 0;
}

async function switchAdminSection(section) {
  adminSection = section;
  ++activityVersion;
  $('accounts-panel').hidden = section !== 'accounts';
  $('activity-panel').hidden = section === 'accounts';
  for (const id of ['accounts', 'rooms', 'subjects']) {
    $('tab-' + id).setAttribute('aria-pressed', String(section === id));
  }
  if (section === 'accounts') return;
  activityPage = 0;
  $('activity-title').textContent = activityLabels[section];
  $('add-managed-item').setAttribute('aria-label', 'เพิ่ม' + itemLabels[section]);
  $('add-managed-item').title = 'เพิ่ม' + itemLabels[section];
  $('show-archived-items').checked = false;
  $('room-table-wrap').hidden = section !== 'rooms';
  $('course-table-wrap').hidden = section !== 'subjects';
  $('course-filter').open = false;
  $('room-filter-menu').open = false;
  $('room-table-body').replaceChildren();
  $('course-table-body').replaceChildren();
  await loadActivity();
}

async function loadActivity() {
  const version = ++activityVersion;
  const section = adminSection;
  const archived = $('show-archived-items').checked;
  const response = section === 'rooms'
    ? await client.rpc('list_school_room_details', { show_archived: archived })
    : await client.rpc('list_school_course_details', { show_archived: archived });
  if (version !== activityVersion) return;
  const rows = result(response);
  const recent = (section === 'subjects' ? courseSort : $('activity-sort').value) === 'recent';
  rows.sort((first, second) => {
    const firstTime = first.last_activity ? Date.parse(first.last_activity) : 0;
    const secondTime = second.last_activity ? Date.parse(second.last_activity) : 0;
    return recent ? secondTime - firstTime : firstTime - secondTime;
  });
  activityPage = Math.min(activityPage, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  const offset = activityPage * pageSize;
  const visibleRows = rows.slice(offset, offset + pageSize);
  $('activity-page').textContent = String(activityPage + 1);
  $('activity-prev').disabled = activityPage === 0;
  $('activity-next').disabled = offset + pageSize >= rows.length;
  if (section === 'subjects') {
    renderCourseTable(visibleRows, archived);
    return;
  }
  renderRoomTable(visibleRows, archived);
}

function renderRoomTable(rooms, archived) {
  const body = $('room-table-body');
  body.replaceChildren(...rooms.map((room) => {
    const row = node('tr', '');
    const faculty = node('td', '');
    faculty.append(managedViewButton('rooms', room, room.faculty || room.name, 'course-name-button'));
    row.append(faculty, node('td', room.major || '—'), node('td', room.study_year || '—'),
      activityDateCell(room.last_activity), teacherNameCell(room.teacher_name));
    return row;
  }));
  if (!rooms.length) {
    const row = node('tr', '');
    const cell = node('td', archived ? 'ไม่มีห้องที่ลบแล้ว' : 'ยังไม่มีห้องในระบบ', 'muted');
    cell.colSpan = 5;
    row.append(cell);
    body.append(row);
  }
}

function managedViewButton(section, item, label, css) {
  const view = node('button', label, css);
  view.type = 'button';
  view.setAttribute('aria-label', 'ดู' + itemLabels[section] + ' ' + item.name);
  view.onclick = () => void busy(view, async () => {
    await changeManagedItem(section, item, 'view');
    if (adminSection === section) await openManagedItem(section, item);
  });
  return view;
}

function renderCourseTable(rows, archived) {
  const body = $('course-table-body');
  body.replaceChildren(...rows.map((course) => {
    const row = node('tr', '');
    const name = node('td', '');
    name.append(managedViewButton('subjects', course, course.name, 'course-name-button'));
    row.append(node('td', course.course_code), name,
      activityDateCell(course.last_activity), teacherNameCell(course.teacher_name));
    return row;
  }));
  if (!rows.length) {
    const row = node('tr', '');
    const cell = node('td', archived ? 'ไม่มีรายวิชาที่ลบแล้ว' : 'ยังไม่มีรายวิชาในระบบ', 'muted');
    cell.colSpan = 4;
    row.append(cell);
    body.append(row);
  }
}

function activityDateCell(timestamp) {
  const cell = node('td', timestamp ? activityDateFormat.format(new Date(timestamp)) : '—', 'activity-date-cell');
  cell.title = timestamp ? timeFormat.format(new Date(timestamp)) : 'ยังไม่มีกิจกรรม';
  return cell;
}

function teacherNameCell(name) {
  const cell = node('td', name?.trim() || '—', 'person-name-cell');
  if (name) cell.title = name;
  return cell;
}

function syncCourseSort() {
  for (const order of ['quiet', 'recent']) $('course-sort-' + order).setAttribute('aria-pressed', String(courseSort === order));
}

async function changeManagedItem(section, item, operation, form) {
  if (section === 'rooms' && operation === 'save') {
    result(await client.rpc('save_school_room_details', {
      room_id: item?.id ?? null, room_faculty: form.room_faculty.value,
      room_major: form.room_major.value, room_year: Number(form.room_year.value),
      room_teacher: form.teacher_email.value || null, room_phone: form.room_phone.value,
    }));
    return;
  }
  if (section === 'subjects' && operation === 'save') {
    const studentCodes = [];
    for (const row of $('course-student-rows').children) {
      const input = row.querySelector('input');
      if (!input.value.trim()) continue;
      const match = courseStudentMatches.get(row);
      if (!match || match.code !== input.value.trim().toUpperCase()) {
        input.focus();
        throw Error('กรุณาตรวจรหัสนักศึกษาให้ถูกต้องก่อนบันทึก');
      }
      if (!studentCodes.includes(match.code)) studentCodes.push(match.code);
    }
    result(await client.rpc('save_course_with_students', {
      course_id: item?.id ?? null, title: form.item_name.value, teacher: form.teacher_email.value || null,
      code: form.item_code.value, pasted_link: form.course_link.value, student_codes: studentCodes,
    }));
    return;
  }
  result(await client.rpc('change_managed_item', {
    item_kind: section, item_id: item?.id ?? null, operation,
    item_name: form?.item_name.value ?? null,
    teacher_email: form?.teacher_email.value || null,
    course_room: null,
    item_code: form?.item_code.value || null,
  }));
}

async function openManagedItem(section, item) {
  const roleVersion = authVersion;
  const ownerEmail = item ? item.owner_email || '' : signedInEmail;
  const ownerName = item ? item.teacher_name || 'ยังไม่ได้กำหนด' : profile.full_name;
  const [roster, contact] = await Promise.all([
    section === 'subjects' && item ? client.rpc('list_course_students', { target_course: item.id }).then(result) : [],
    ownerEmail ? client.rpc('get_teacher_contact', { account_email: ownerEmail }).then(result) : null,
  ]);
  if (roleVersion !== authVersion || section !== adminSection) return;
  managedKind = section;
  managedItem = item;
  const editor = $('manage-item');
  editor.reset();
  $('assign-room-student').reset();
  const form = fields(editor);
  const archived = Boolean(item?.archived_at);
  const isRoom = section === 'rooms';
  $('managed-title').textContent = (item ? '' : 'เพิ่ม') + itemLabels[section] + (item ? ' · ' + item.name : '');
  form.item_name.value = item?.name ?? '';
  $('managed-name-label').hidden = isRoom;
  form.item_name.required = !isRoom && !archived;
  form.item_name.readOnly = archived;
  $('managed-code-field').hidden = section !== 'subjects';
  form.item_code.required = section === 'subjects' && !archived;
  form.item_code.readOnly = archived;
  form.item_code.value = item?.course_code ?? '';
  form.teacher_email.value = ownerEmail;
  form.owner_name.value = ownerName;
  $('managed-room-fields').hidden = !isRoom;
  $('managed-course-contacts').hidden = isRoom;
  $('managed-course-link').hidden = isRoom;
  form.course_link.value = item?.course_link ?? '';
  form.course_link.disabled = isRoom || archived;
  for (const [name, value] of [['room_faculty',item?.faculty], ['room_major',item?.major],
    ['room_year',item?.study_year], ['room_phone',item?.teacher_phone]]) {
    form[name].value = isRoom ? value ?? '' : '';
    form[name].required = isRoom && !archived;
    form[name].readOnly = archived;
  }
  $('managed-students-field').hidden = isRoom;
  $('course-student-rows').replaceChildren();
  $('add-course-student').hidden = true;
  if (!isRoom) {
    if (roster.length) roster.forEach((student) => appendCourseStudent(student, archived));
    else if (!archived) appendCourseStudent();
  }
  form.course_email.value = ownerEmail;
  form.course_phone.value = contact?.phone ?? '';
  if (isRoom) form.room_phone.value = item?.teacher_phone || contact?.phone || '';
  $('archive-managed-item').hidden = !item;
  $('archive-managed-item').textContent = (archived ? 'คืน' : 'ลบ') + itemLabels[section];
  $('archive-managed-item').className = archived ? 'secondary' : 'danger';
  $('save-managed-item').hidden = archived;
  $('assign-room-student').hidden = section !== 'rooms' || !item || archived;
  $('managed-error').hidden = true;
  $('managed-feedback').hidden = true;
  $('managed-dialog').showModal();
}

function appendCourseStudent(student, archived = false) {
  const row = node('div', '', 'course-student-record');
  const label = node('label', 'รหัสนักศึกษา');
  const input = node('input', '');
  input.placeholder = 'กรอกรหัสนักศึกษา';
  input.maxLength = 32;
  input.autocomplete = 'off';
  input.readOnly = archived;
  label.append(input);
  const summary = node('div', '', 'course-student-match');
  summary.hidden = true;
  row.append(label, summary);
  $('course-student-rows').append(row);
  const render = (match) => {
    courseStudentMatches.set(row, match);
    summary.hidden = !match;
    summary.replaceChildren();
    if (match) {
      summary.append(node('strong', match.name), node('span', match.faculty),
        node('span', match.major), node('span', match.email));
      if (!archived) {
        const remove = node('button', 'เอาออก', 'secondary');
        remove.type = 'button';
        remove.onclick = () => {
          row.remove();
          if (!$('course-student-rows').children.length) appendCourseStudent();
          syncCourseStudentAdd();
        };
        summary.append(remove);
      }
    }
    syncCourseStudentAdd();
  };
  let timer;
  const lookup = async () => {
    const code = input.value.trim();
    if (!code) return;
    try {
      const match = result(await client.rpc('find_course_student', { student_code_input: code }));
      if (row.isConnected && input.value.trim() === code) render(match);
    } catch (error) {
      if (row.isConnected && input.value.trim() === code) managedError(error);
    }
  };
  input.oninput = () => {
    clearTimeout(timer);
    render(null);
    timer = setTimeout(lookup, 300);
  };
  input.onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(timer);
      void lookup();
    }
  };
  if (student) {
    input.value = student.code;
    render(student);
  }
  return input;
}

function syncCourseStudentAdd() {
  const rows = [...$('course-student-rows').children];
  $('add-course-student').hidden = Boolean(managedItem?.archived_at) || rows.length >= 200 ||
    !rows.some((row) => courseStudentMatches.get(row)) ||
    rows.some((row) => !courseStudentMatches.get(row));
}

function managedError(error) {
  $('managed-error').textContent = error.message;
  $('managed-error').hidden = false;
}

async function finishManagedItem(message) {
  $('managed-dialog').close();
  notice(message);
  await loadActivity().catch((error) => notice(error.message, true));
}

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error('อ่านเอกสารแนบไม่สำเร็จ'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

submit('tester-login', async (form) => {
  const username = form.username.value.trim().toLowerCase();
  const { error } = await client.auth.signInWithPassword({
    email: username + '@tester.school-leave.invalid',
    password: form.password.value,
  });
  if (error) throw Error('เข้าสู่ระบบไม่สำเร็จ กรุณาตรวจ User และ Password');
  $('tester-login').reset();
});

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

function setAddOptions(open) {
  $('account-add-options').hidden = !open;
  $('new-account').setAttribute('aria-expanded', String(open));
}

const addControl = $('account-add-control');
addControl.onpointerenter = (event) => {
  if (event.pointerType === 'mouse') setAddOptions(true);
};
addControl.onpointerleave = () => {
  if (!$('account-add-options').contains(document.activeElement)) setAddOptions(false);
};
$('new-account').onclick = (event) => {
  setAddOptions(true);
  if (!event.detail) $('add-main-account').focus();
};
addControl.onkeydown = (event) => {
  if (event.key !== 'Escape') return;
  setAddOptions(false);
  $('new-account').focus();
};
document.addEventListener('pointerdown', (event) => {
  if (!addControl.contains(event.target)) setAddOptions(false);
});
$('add-main-account').onclick = () => {
  setAddOptions(false);
  void busy($('add-main-account'), () => openAccount());
};

const testerForm = $('manage-tester');
const testerStudentFields = $('student-intake').querySelector('.intake-grid').cloneNode(true);
testerStudentFields.querySelector('[name=email]').closest('label').remove();
const testerScheduleOther = testerStudentFields.querySelector('[name=schedule_other]');
testerScheduleOther.closest('label').removeAttribute('id');
$('tester-student').append(testerStudentFields);

function syncTesterFields() {
  const student = testerForm.elements.role.value === 'student';
  $('tester-student').hidden = $('tester-student').disabled = !student;
  $('tester-teacher').hidden = $('tester-teacher').disabled = student;
  const other = student && testerForm.elements.schedule.value === 'other';
  testerScheduleOther.closest('label').hidden = !other;
  testerScheduleOther.required = other;
}
testerForm.elements.role.onchange = syncTesterFields;
testerForm.elements.schedule.onchange = syncTesterFields;
let editingTester;

function openTester(account) {
  editingTester = account;
  testerForm.reset();
  if (account) {
    for (const control of testerForm.elements) {
      if (control.name && control.name !== 'password') control.value = account[control.name] ?? '';
    }
  }
  testerForm.elements.password.required = !account;
  $('tester-title').textContent = account ? 'แก้ไขบัญชีผู้ทดลอง' : 'จัดการสิทธิ์ผู้ทดลอง';
  $('tester-password-label').textContent = account ? 'รหัสผ่านใหม่' : 'Password';
  $('tester-password-help').hidden = !account;
  $('save-tester').textContent = account ? 'บันทึกการแก้ไข' : 'สร้างบัญชีผู้ทดลอง';
  syncTesterFields();
  $('tester-error').hidden = true;
  $('tester-dialog').showModal();
}

async function testerRequest(body) {
  const { data, error } = await client.functions.invoke('create-school-tester', { body });
  if (error) {
    const details = await error.context?.json?.().catch(() => null);
    throw Error(details?.message || 'เชื่อมต่อระบบจัดการบัญชีผู้ทดลองไม่สำเร็จ');
  }
  return data;
}

async function loadTesters() {
  const directory = $('tester-directory');
  const version = authVersion;
  directory.replaceChildren(node('p', 'กำลังโหลดรายชื่อผู้ทดลอง…', 'muted'));
  try {
    const { accounts } = await testerRequest({ action: 'list' });
    if (version !== authVersion) return;
    accounts.sort((first, second) => first.full_name.localeCompare(second.full_name, 'th')
      || first.username.localeCompare(second.username));
    directory.replaceChildren(...accounts.map((account) => {
      const button = node('button', '', 'account-choice');
      button.type = 'button';
      button.append(node('strong', account.full_name || account.username),
        node('span', account.username), node('span', roleNames[account.role], 'badge'));
      button.onclick = () => openTester(account);
      return button;
    }));
    if (!accounts.length) directory.append(node('p', 'ยังไม่มีบัญชีผู้ทดลอง', 'muted'));
  } catch (error) {
    if (version === authVersion) directory.replaceChildren(node('p', error.message, 'notice error'));
  }
}

$('tester-picker').ontoggle = () => {
  if ($('tester-picker').open && profile?.role === 'admin') void loadTesters();
};
$('add-tester-account').onclick = () => {
  setAddOptions(false);
  openTester();
};
$('close-tester').onclick = () => $('tester-dialog').close();
$('tester-dialog').onclose = () => testerForm.reset();
submit('manage-tester', async () => {
  $('tester-error').hidden = true;
  const body = Object.fromEntries(new FormData(testerForm));
  const account = editingTester;
  if (account) Object.assign(body, { action: 'update', id: account.id });
  await testerRequest(body);
  $('tester-dialog').close();
  notice(account ? 'บันทึกการแก้ไขบัญชีผู้ทดลองแล้ว' : 'สร้างบัญชีผู้ทดลองแล้ว');
  if ($('tester-picker').open) await loadTesters();
  else $('tester-picker').open = true;
}, (error) => {
  $('tester-error').textContent = error.message;
  $('tester-error').hidden = false;
});
$('add-course-student').onclick = () => { appendCourseStudent().focus(); syncCourseStudentAdd(); };
$('exit-course-room').onclick = () => $('student-course-dialog').close();
fields($('student-intake')).schedule.onchange = syncIntakeSchedule;
submit('student-intake', async () => {
  const version = authVersion;
  const data = Object.fromEntries(new FormData($('student-intake')));
  delete data.email;
  $('intake-error').hidden = true;
  result(await client.rpc('save_student_intake', { details: data }));
  if (version !== authVersion) return;
  const { session } = result(await client.auth.getSession());
  if (version === authVersion) await showSession(session, version);
}, (error) => {
  $('intake-error').textContent = error.message;
  $('intake-error').hidden = false;
});
for (const section of ['accounts', 'rooms', 'subjects']) {
  const button = $('tab-' + section);
  button.onclick = () => void busy(button, () => switchAdminSection(section));
}
$('activity-sort').onchange = () => {
  activityPage = 0;
  $('room-filter-menu').open = false;
  void loadActivity().catch((error) => notice(error.message, true));
};
for (const order of ['quiet', 'recent']) {
  $('course-sort-' + order).onclick = () => {
    courseSort = order;
    activityPage = 0;
    syncCourseSort();
    $('course-filter').open = false;
    $('course-filter').querySelector('summary').focus();
    void loadActivity().catch((error) => notice(error.message, true));
  };
}
$('show-archived-items').onchange = $('activity-sort').onchange;
for (const [id, step] of [['activity-prev', -1], ['activity-next', 1]]) {
  $(id).onclick = () => {
    activityPage += step;
    void loadActivity().catch((error) => notice(error.message, true));
  };
}
$('add-managed-item').onclick = () => void busy($('add-managed-item'), () => openManagedItem(adminSection));
$('close-managed-item').onclick = () => $('managed-dialog').close();
submit('manage-item', async (form) => {
  await changeManagedItem(managedKind, managedItem, 'save', form);
  await finishManagedItem('บันทึก' + itemLabels[managedKind] + 'แล้ว');
}, managedError);
$('archive-managed-item').onclick = () => void busy($('archive-managed-item'), async () => {
  if (!managedItem) return;
  const action = managedItem.archived_at ? 'restore' : 'archive';
  if (action === 'archive' && !window.confirm('ลบ ' + managedItem.name + ' ออกจากรายการ? สามารถคืนได้ภายหลัง')) return;
  await changeManagedItem(managedKind, managedItem, action);
  await finishManagedItem((action === 'archive' ? 'ลบ' : 'คืน') + itemLabels[managedKind] + 'แล้ว');
}, managedError);
submit('assign-room-student', async (form) => {
  if (!managedItem || managedKind !== 'rooms') return;
  result(await client.rpc('assign_student_room', { room_id: managedItem.id, student_email: form.student_email.value }));
  $('managed-error').hidden = true;
  $('managed-feedback').textContent = 'จัดนักศึกษาเข้าห้องแล้ว';
  $('managed-feedback').hidden = false;
  form.student_email.value = '';
}, managedError);
$('remove-account').onclick = () => void busy($('remove-account'), async () => {
  const account = selectedAccount;
  if (!account) return;
  if (account.active && !window.confirm('ลบบัญชี ' + account.email + ' ออกจากการใช้งาน? สามารถคืนบัญชีได้จากรายชื่อ')) return;
  result(await client.rpc('set_school_account_active', {
    account_email: account.email, enabled: !account.active,
  }));
  $('account-dialog').close();
  notice(account.active ? 'ลบบัญชีออกจากการใช้งานแล้ว' : 'คืนบัญชีแล้ว');
  await loadAdmin();
}, (error) => {
  $('account-error').textContent = error.message;
  $('account-error').hidden = false;
});
$('clear-account').onclick = () => $('account-dialog').close();
$('add-account-row').onclick = () => appendAccountRow().querySelector('[name=email]').focus();
$('account-dialog').oncancel = (event) => {
  if ($('save-accounts').disabled) event.preventDefault();
};
$('account-picker').ontoggle = () => {
  if ($('account-picker').open && profile?.role === 'admin') {
    void loadAdmin().catch((error) => notice(error.message, true));
  }
};
function refreshAccountSearch() {
  clearTimeout(accountSearchTimer);
  accountPage = 0;
  void loadAdmin().catch((error) => notice(error.message, true));
}
$('search-accounts').onsubmit = (event) => {
  event.preventDefault();
  refreshAccountSearch();
};
fields($('search-accounts')).query.addEventListener('input', () => {
  clearTimeout(accountSearchTimer);
  ++accountListVersion;
  $('account-prev').disabled = true;
  $('account-next').disabled = true;
  accountSearchTimer = setTimeout(refreshAccountSearch, 180);
});
for (const [id, offset] of [['account-prev', -1], ['account-next', 1]]) {
  $(id).onclick = async () => {
    const previous = accountPage;
    accountPage = Math.max(0, accountPage + offset);
    try { await loadAdmin(); } catch (error) {
      accountPage = previous;
      notice(error.message, true);
    }
  };
}
submit('manage-user', async () => {
  const rows = Array.from($('account-rows').children, (row) => ({
    email: row.querySelector('[name=email]').value.trim(),
    full_name: row.querySelector('[name=full_name]').value.trim(),
    role: row.querySelector('[name=role]').value,
    phone: row.querySelector('[name=phone]').value.trim(),
    affiliation: row.querySelector('[name=affiliation]').value.trim(),
    editing: accountEditing,
  }));
  $('account-error').hidden = true;
  const controls = [...$('manage-user').elements].filter((element) => !element.disabled);
  controls.forEach((element) => { element.disabled = true; });
  try {
    result(await client.rpc('save_accounts_with_teacher_contacts', { account_rows: rows }));
  } finally {
    controls.forEach((element) => { element.disabled = false; });
  }
  $('account-dialog').close();
  fields($('search-accounts')).query.value = rows.length === 1 ? rows[0].full_name : '';
  accountPage = 0;
  notice('บันทึกแล้ว ' + rows.length + ' บัญชี');
  if ($('account-picker').open) {
    await loadAdmin().catch((error) => notice(error.message, true));
  }
  else $('account-picker').open = true;
}, (error) => {
  $('account-error').textContent = error.message;
  $('account-error').hidden = false;
});

async function start() {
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
