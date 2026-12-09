import { createClient } from "npm:@supabase/supabase-js@2.89.0";

const site = "https://phitchakorn69.github.io";
const headers = {
  "Access-Control-Allow-Origin": site,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const suffix = "@tester.school-leave.invalid";
const studentFields = ["student_code", "faculty", "study_group", "major", "study_year", "program", "schedule", "campus", "schedule_other"];
const metadataFields = ["full_name", "phone", "contact", "affiliation", ...studentFields];
const isTester = (user) => user?.email?.endsWith(suffix) &&
  ["teacher", "student"].includes(user.app_metadata?.school_test_role);
const respond = (status, message) =>
  Response.json({ message }, { status, headers });
const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return respond(405, "Method not allowed");
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return respond(401, "Sign-in required");
  const caller = createClient(url, serviceKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false },
  });
  const { data: role, error: roleError } = await caller.rpc("school_role");
  if (roleError || role !== "admin") return respond(403, "Administrator access required");

  const input = await request.json().catch(() => null);
  if (!input || typeof input !== "object") return respond(400, "Invalid form");
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  if (input.action === "list") {
    const accounts = [];
    for (let page = 1; ; page++) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
      if (error) return respond(502, "โหลดรายชื่อผู้ทดลองไม่สำเร็จ");
      for (const user of data.users.filter(isTester)) {
        const details = Object.fromEntries(metadataFields.map((key) => {
          const value = user.user_metadata?.[key];
          return [key, typeof value === "string" ? value : ""];
        }));
        accounts.push({ ...details, id: user.id, username: user.email.slice(0, -suffix.length),
          role: user.app_metadata.school_test_role });
      }
      if (data.users.length < 200 || page >= data.lastPage) break;
    }
    return Response.json({ accounts }, { headers });
  }

  const editing = input.action === "update";
  if (editing) {
    if (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/i.test(input.id)) {
      return respond(400, "บัญชีผู้ทดลองไม่ถูกต้อง");
    }
    const { data, error } = await admin.auth.admin.getUserById(input.id);
    if (error || !isTester(data?.user)) return respond(404, "ไม่พบบัญชีผู้ทดลอง");
  }
  const read = (key) => typeof input[key] === "string" ? input[key].trim() : "";
  const username = read("username").toLowerCase();
  const password = input.password ?? "";
  const testRole = read("role");
  const contact = read("contact");
  const fullName = read("full_name");
  const phone = read("phone");
  if (!/^[a-z0-9._-]{3,32}$/.test(username) || typeof password !== "string" ||
      ((!editing || password !== "") && (password.length < 8 || new TextEncoder().encode(password).length > 72)) ||
      !["teacher", "student"].includes(testRole) || contact.length > 160 ||
      !fullName || fullName.length > 120 || !phone || phone.length > 24) {
    return respond(400, "ตรวจ User, Password และข้อมูลผู้ทดลองอีกครั้ง");
  }

  const fields = testRole === "teacher" ? ["affiliation"] :
    studentFields.filter((field) => field !== "schedule_other");
  if (testRole === "student" && read("schedule") === "other") fields.push("schedule_other");
  const details = Object.fromEntries(fields.map((field) => [field, read(field)]));
  if (Object.values(details).some((value) => !value || value.length > 150)) {
    return respond(400, "กรุณากรอกข้อมูลตามบทบาทให้ครบ");
  }
  const studentOptions = {
    study_year: ["1", "3"],
    program: ["doctoral", "masters", "bachelors-4", "bachelors-transfer", "graduate-diploma"],
    schedule: ["regular", "weekend", "other"],
    campus: ["saphan-mai", "rangsit", "nonthaburi"],
  };
  if (testRole === "student" &&
      Object.entries(studentOptions).some(([field, choices]) => !choices.includes(details[field]))) {
    return respond(400, "กรุณาตรวจตัวเลือกของนักเรียน");
  }

  const metadata = { full_name: fullName, phone, contact, ...details };
  if (editing) {
    for (const key of metadataFields) if (!(key in metadata)) metadata[key] = null;
  }
  const attributes = {
    email: username + suffix,
    email_confirm: true,
    app_metadata: { school_test_role: testRole },
    user_metadata: metadata,
    ...(password ? { password } : {}),
  };
  const { error } = editing
    ? await admin.auth.admin.updateUserById(input.id, attributes)
    : await admin.auth.admin.createUser(attributes);
  if (error) {
    if (error.code === "email_exists" || error.code === "user_already_exists") {
      return respond(409, "User นี้ถูกใช้แล้ว");
    }
    return respond(400, "บันทึกบัญชีไม่ได้ กรุณาตรวจ User และ Password");
  }
  return respond(editing ? 200 : 201, "บันทึกบัญชีผู้ทดลองแล้ว");
});
