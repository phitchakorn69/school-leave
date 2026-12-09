import { createClient } from "npm:@supabase/supabase-js@2.89.0";

const site = "https://phitchakorn69.github.io";
const headers = {
  "Access-Control-Allow-Origin": site,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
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
  const read = (key) => typeof input[key] === "string" ? input[key].trim() : "";
  const username = read("username").toLowerCase();
  const password = input.password;
  const testRole = read("role");
  const contact = read("contact");
  const fullName = read("full_name");
  const phone = read("phone");
  if (!/^[a-z0-9._-]{3,32}$/.test(username) || typeof password !== "string" ||
      password.length < 8 || new TextEncoder().encode(password).length > 72 ||
      !["teacher", "student"].includes(testRole) || contact.length > 160 ||
      !fullName || fullName.length > 120 || !phone || phone.length > 24) {
    return respond(400, "ตรวจ User, Password และข้อมูลผู้ทดลองอีกครั้ง");
  }

  const fields = testRole === "teacher" ? ["affiliation"] :
    ["student_code", "faculty", "study_group", "major", "study_year", "program", "schedule", "campus"];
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

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { error } = await admin.auth.admin.createUser({
    email: `${username}@tester.school-leave.invalid`,
    email_confirm: true,
    password,
    app_metadata: { school_test_role: testRole },
    user_metadata: { full_name: fullName, phone, contact, ...details },
  });
  if (error) {
    if (error.code === "email_exists" || error.code === "user_already_exists") {
      return respond(409, "User นี้ถูกใช้แล้ว");
    }
    return respond(400, "สร้างบัญชีไม่ได้ กรุณาตรวจ User และ Password");
  }
  return respond(201, "สร้างบัญชีผู้ทดลองแล้ว");
});
