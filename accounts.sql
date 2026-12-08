begin;

create extension if not exists pg_trgm with schema extensions;

alter table public.profiles add column if not exists first_name text;
alter table public.profiles add column if not exists last_name text;

update public.profiles
set first_name = split_part(trim(full_name), ' ', 1),
    last_name = trim(substr(trim(full_name), length(split_part(trim(full_name), ' ', 1)) + 1))
where first_name is null;

create table if not exists public.pending_school_accounts (
  email text primary key check (email = lower(email) and email ~ '^[^@[:space:]]+@northbkk[.]ac[.]th$'),
  first_name text not null,
  last_name text not null,
  role text not null check (role in ('student', 'teacher', 'admin')),
  active boolean not null
);
alter table public.pending_school_accounts enable row level security;
revoke all on public.pending_school_accounts from public, anon, authenticated;

create or replace function public.register_school_student() returns void
language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := public.school_identity();
  school_email text;
  display_name text;
  name_first text;
  name_last text;
  entry public.pending_school_accounts;
begin
  if account_id is null then raise exception 'กรุณาเข้าสู่ระบบด้วยบัญชี Google ของโรงเรียน'; end if;
  select lower(u.email), left(coalesce(nullif(trim(i.identity_data->>'full_name'), ''),
    nullif(trim(i.identity_data->>'name'), ''), split_part(u.email, '@', 1)), 120)
  into school_email, display_name
  from auth.users u join auth.identities i on i.user_id = u.id and i.provider = 'google'
  where u.id = account_id and lower(i.identity_data->>'email') = lower(u.email)
  order by i.created_at limit 1;
  perform pg_advisory_xact_lock(hashtextextended(school_email, 0));

  select * into entry from public.pending_school_accounts p where p.email = school_email;
  if found then
    insert into public.profiles (id, full_name, first_name, last_name, role, active)
    values (account_id, entry.first_name || ' ' || entry.last_name, entry.first_name,
      entry.last_name, entry.role, entry.active)
    on conflict (id) do nothing;
    delete from public.pending_school_accounts p where p.email = school_email;
  else
    name_first := split_part(display_name, ' ', 1);
    name_last := trim(substr(display_name, length(name_first) + 1));
    insert into public.profiles (id, full_name, first_name, last_name, role, active)
    values (account_id, display_name, name_first, name_last, 'student', true)
    on conflict (id) do nothing;
  end if;
end $$;

create or replace function public.save_school_account(
  account_email text, given_name text, family_name text, account_role text, enabled boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare
  school_email text := lower(trim(account_email));
  name_first text := trim(given_name);
  name_last text := trim(family_name);
  account_id uuid;
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  if school_email is null or school_email !~ '^[^@[:space:]]+@northbkk[.]ac[.]th$'
    or length(school_email) > 254 then raise exception 'กรอกอีเมล @northbkk.ac.th'; end if;
  if coalesce(name_first, '') = '' or coalesce(name_last, '') = ''
    or length(name_first) > 59 or length(name_last) > 60
    then raise exception 'กรุณาระบุชื่อและนามสกุลตามความยาวที่กำหนด'; end if;
  if account_role is null or account_role not in ('admin','teacher','student') or enabled is null
    then raise exception 'กรุณาตรวจบทบาทและสถานะ'; end if;
  perform pg_advisory_xact_lock(hashtextextended(school_email, 0));
  select id into account_id from auth.users where lower(email) = school_email;
  if account_id is null then
    insert into public.pending_school_accounts (email, first_name, last_name, role, active)
    values (school_email, name_first, name_last, account_role, enabled)
    on conflict (email) do update set first_name = excluded.first_name, last_name = excluded.last_name,
      role = excluded.role, active = excluded.active;
    return;
  end if;
  if account_id = public.school_identity() and (account_role <> 'admin' or not enabled)
    then raise exception 'บัญชีเจ้าหน้าที่ที่ใช้งานอยู่ต้องคงสิทธิ์ของตนเอง'; end if;
  insert into public.profiles (id, full_name, first_name, last_name, role, active)
  values (account_id, name_first || ' ' || name_last, name_first, name_last, account_role, enabled)
  on conflict (id) do update set full_name = excluded.full_name, first_name = excluded.first_name,
    last_name = excluded.last_name, role = excluded.role, active = excluded.active,
    classroom_id = case when excluded.role = 'student' then profiles.classroom_id end;
  delete from public.pending_school_accounts p where p.email = school_email;
  if account_role <> 'teacher' or not enabled then
    update public.classrooms set teacher_id = null where teacher_id = account_id;
  end if;
end $$;

create or replace function public.list_school_accounts(search_text text, page_offset integer)
returns table(email text, first_name text, last_name text, role text, active boolean, waiting boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  q text := regexp_replace(lower(trim(left(coalesce(search_text, ''), 120))), '[[:space:]]+', ' ', 'g');
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  return query
  select a.email, a.first_name, a.last_name, a.role, a.active, a.waiting
  from (
    select lower(u.email)::text as email, p.first_name, p.last_name, p.role, p.active, false as waiting
    from public.profiles p join auth.users u on u.id = p.id
    where lower(u.email) ~ '^[^@[:space:]]+@northbkk[.]ac[.]th$'
    union all
    select p.email, p.first_name, p.last_name, p.role, p.active, true
    from public.pending_school_accounts p
  ) a
  cross join lateral (
    select lower(trim(concat_ws(' ', a.first_name, a.last_name))) as full_name,
      lower(coalesce(a.first_name, '')) as given_name,
      lower(coalesce(a.last_name, '')) as surname
  ) n
  cross join lateral (
    select greatest(extensions.similarity(q, n.full_name),
                    extensions.word_similarity(q, n.full_name),
                    extensions.similarity(q, n.given_name),
                    extensions.similarity(q, n.surname)) as score,
      case
        when q = n.full_name then 0
        when starts_with(n.full_name, q) or starts_with(n.surname, q) then 1
        when strpos(replace(n.full_name, ' ', ''), replace(q, ' ', '')) > 0 then 2
        else 3
      end as priority
  ) rank
  where q = '' or rank.priority < 3 or (length(q) >= 3 and rank.score >= 0.18)
  order by case when q = '' then 0 else rank.priority end,
    case when q = '' then 0 else rank.score end desc, n.full_name, a.email
  limit 21 offset greatest(coalesce(page_offset, 0), 0);
end $$;

create or replace function public.save_school_accounts(account_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  item record;
  school_email text;
  display_name text;
  name_first text;
  name_last text;
  row_count integer;
  matching_id uuid;
  existing_active boolean;
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  if jsonb_typeof(account_rows) is distinct from 'array' then raise exception 'รายการบัญชีไม่ถูกต้อง'; end if;
  row_count := jsonb_array_length(account_rows);
  if row_count < 1 or row_count > 25 then raise exception 'เพิ่มได้ครั้งละ 1 ถึง 25 บัญชี'; end if;
  if (select count(distinct lower(trim(x.value->>'email'))) from jsonb_array_elements(account_rows) x) <> row_count
    then raise exception 'กรุณากรอกอีเมลให้ครบและไม่ซ้ำกัน'; end if;

  for item in
    select * from jsonb_to_recordset(account_rows) as r(email text, full_name text, role text, editing boolean)
    order by lower(trim(r.email))
  loop
    school_email := lower(trim(item.email));
    if school_email !~ '^[^@[:space:]]+@northbkk[.]ac[.]th$'
      then raise exception 'กรุณาใช้อีเมล @northbkk.ac.th'; end if;
    display_name := regexp_replace(trim(item.full_name), '[[:space:]]+', ' ', 'g');
    name_first := split_part(display_name, ' ', 1);
    name_last := trim(substr(display_name, length(name_first) + 1));
    perform pg_advisory_xact_lock(hashtextextended(school_email, 0));
    select u.id into matching_id from auth.users u where lower(u.email) = school_email;
    select p.active into existing_active from public.profiles p where p.id = matching_id;
    if not found then
      select p.active into existing_active from public.pending_school_accounts p where p.email = school_email;
    end if;
    if existing_active is not null and not coalesce(item.editing, false)
      then raise exception 'บัญชี % มีอยู่แล้ว ให้เลือกจากผลค้นหาเพื่อแก้ไข', school_email; end if;
    if existing_active is null and coalesce(item.editing, false)
      then raise exception 'ไม่พบบัญชี % กรุณาค้นหาใหม่', school_email; end if;
    perform public.save_school_account(school_email, name_first, name_last, item.role, coalesce(existing_active, true));
  end loop;
  return row_count;
end $$;

revoke execute on function public.save_school_account(text,text,text,text,boolean),
  public.list_school_accounts(text,integer), public.save_school_accounts(jsonb) from public, anon, authenticated;
grant execute on function public.save_school_account(text,text,text,text,boolean),
  public.list_school_accounts(text,integer), public.save_school_accounts(jsonb) to authenticated;

commit;
