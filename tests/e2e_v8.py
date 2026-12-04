"""Teste ponta a ponta da v8 no Chrome real, com um Supabase falso que imita
Auth (login, refresh, troca de senha), PostgREST com as regras de RLS da Fase 2
e a Edge Function admin-users."""
import json, threading, http.server, functools, urllib.parse, datetime, uuid
from playwright.sync_api import sync_playwright

import os, pathlib
ROOT = str(pathlib.Path(__file__).resolve().parent.parent); OUT = os.environ.get("SHOTS", "/tmp")
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
handler.log_message = lambda *a, **k: None
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 8767), handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

def iso(d, hm):
    h, m = map(int, hm.split(":"))
    return datetime.datetime(d.year, d.month, d.day, h, m, tzinfo=datetime.timezone(datetime.timedelta(hours=-3))).astimezone(datetime.timezone.utc).isoformat().replace("+00:00", ".000Z")

base_user = {"journeyType":"integral","department":"","workSchedule":"","expectedHoursWeekly":[0,8,8,8,8,8,0],"isActive":True,"createdAt":"2026-04-01T10:00:00.000Z","updatedAt":"2026-04-01T10:00:00.000Z"}
profiles = {
  "admin-id-primario": {**base_user, "id":"admin-id-primario","name":"Administrador","username":"admin","role":"admin","companies":["Inova"],"authId":"auth-admin"},
  "maria": {**base_user, "id":"maria","name":"Maria Souza","username":"maria","role":"employee","companies":["Têxtil Cristina","HG Têxtil"],"authId":"auth-maria"},
  "carlos": {**base_user, "id":"carlos","name":"Carlos Mendes","username":"carlos","role":"employee","companies":["HG Têxtil"],"authId":"auth-carlos"},
}
accounts = {  # e-mail -> conta Auth
  "admin@ponto.inovasolucoes.app": {"id":"auth-admin","password":"senhaAdmin1","app_metadata":{},"user_metadata":{"password_changed_at":"x"}},
  "maria@ponto.inovasolucoes.app": {"id":"auth-maria","password":"123456","app_metadata":{"must_change_password":True},"user_metadata":{}},
  "carlos@ponto.inovasolucoes.app": {"id":"auth-carlos","password":"123456","app_metadata":{"must_change_password":True},"user_metadata":{}},
}
tokens = {}
punches = {}
def add(emp, d, t, hm, company, src="self"):
    pid = str(uuid.uuid4())
    punches[pid] = {"id":pid,"employeeId":emp,"punchType":t,"timestamp":iso(d,hm),"source":src,"notes":"","createdAt":iso(d,hm),"company":company,"pairId":None,"revertedAt":None,"revertedBy":None,"revertReason":None}
    return pid
for day in (24, 25, 26):
    d = datetime.date(2026, 11, day)
    for emp, comp in (("maria","Têxtil Cristina"),("carlos","HG Têxtil")):
        add(emp, d, "clock_in", "08:00", comp); add(emp, d, "lunch_out", "12:00", comp)
        add(emp, d, "lunch_in", "13:00", comp); add(emp, d, "clock_out", "17:00", comp)
today = datetime.date(2026, 11, 27)
add("maria", today, "clock_in", "07:58", "Têxtil Cristina"); add("maria", today, "lunch_out", "12:02", "Têxtil Cristina")

schedules = [{"id": f"s-{pid}", "employeeId": pid, "validFrom": "2000-01-01", "expectedHoursWeekly": [0,8,8,8,8,8,0],
              "workSchedule": "", "reason": "Jornada inicial", "createdAt": "2026-11-01T00:00:00Z", "createdBy": None} for pid in profiles]
closings, snapshots, leaves = [], [], []

log = []
offline = {"on": False}

def caller(request):
    auth = request.headers.get("authorization", "")
    return tokens.get(auth.replace("Bearer ", ""))

def profile_of(auth_id):
    return next((p for p in profiles.values() if p["authId"] == auth_id and p["isActive"]), None)

def session_for(email):
    acc = accounts[email]
    tok = f"tok-{uuid.uuid4().hex[:8]}"; tokens[tok] = acc["id"]
    return {"access_token": tok, "refresh_token": f"ref-{acc['id']}", "expires_in": 3600, "token_type": "bearer",
            "user": {"id": acc["id"], "email": email, "app_metadata": acc["app_metadata"], "user_metadata": acc["user_metadata"]}}

def fake(route, request):
    if offline["on"]:
        return route.abort("internetdisconnected")
    u = urllib.parse.urlparse(request.url); q = urllib.parse.parse_qs(u.query); path = u.path
    body = json.loads(request.post_data) if request.post_data else None
    log.append((request.method, path + ("?" + u.query if u.query else ""), dict(request.headers), body))
    js = lambda status, data: route.fulfill(status=status, content_type="application/json", body=json.dumps(data),
                                            headers={"access-control-allow-origin": "*"})
    if request.method == "OPTIONS":
        return route.fulfill(status=200, headers={"access-control-allow-origin":"*","access-control-allow-headers":"*","access-control-allow-methods":"*"})
    if path == "/auth/v1/token":
        if q["grant_type"][0] == "password":
            acc = accounts.get(body["email"])
            if not acc or acc["password"] != body["password"]:
                return js(400, {"error_code": "invalid_credentials", "msg": "Invalid login credentials"})
            return js(200, session_for(body["email"]))
        email = next(e for e, a in accounts.items() if f"ref-{a['id']}" == body["refresh_token"])
        return js(200, session_for(email))
    if path == "/auth/v1/user":
        aid = caller(request)
        if not aid: return js(401, {"msg": "invalid JWT"})
        email, acc = next((e, a) for e, a in accounts.items() if a["id"] == aid)
        if request.method == "PUT":
            if body["password"] == acc["password"]: return js(422, {"error_code":"same_password","msg":"New password should be different from the old password."})
            acc["password"] = body["password"]; acc["user_metadata"].update(body.get("data", {}))
        return js(200, {"id": aid, "email": email, "app_metadata": acc["app_metadata"], "user_metadata": acc["user_metadata"]})
    if path == "/auth/v1/logout":
        return route.fulfill(status=204, headers={"access-control-allow-origin": "*"})
    if path == "/functions/v1/admin-users":
        me = profile_of(caller(request))
        if not me or me["role"] != "admin": return js(403, {"ok": False, "error": "Somente administradores gerenciam usuários."})
        if body["action"] == "create":
            if any(p["username"] == body["username"] for p in profiles.values()): return js(409, {"ok": False, "error": "Este login já está em uso."})
            pid = str(uuid.uuid4()); aid = f"auth-{pid[:6]}"
            accounts[f"{body['username']}@ponto.inovasolucoes.app"] = {"id": aid, "password": body["password"], "app_metadata": {"must_change_password": True}, "user_metadata": {}}
            fields = {k: v for k, v in body.items() if k not in ("action", "password")}
            profiles[pid] = {**base_user, **fields, "id": pid, "role": "employee", "authId": aid}
            return js(200, {"ok": True, "user": profiles[pid]})
        p = profiles[body["id"]]; p.update({k: v for k, v in body.items() if k not in ("action", "password", "id")})
        return js(200, {"ok": True, "user": p})
    if path.startswith("/rest/v1/"):
        table = path.rsplit("/", 1)[-1]
        aid = caller(request); me = profile_of(aid)
        if not me: return js(401, {"message": "JWT expired"})
        is_admin = me["role"] == "admin"
        if table == "close_period":
            if not is_admin: return js(403, {"message": "Somente o administrador fecha períodos."})
            if any(c["period"] == body["p_period"] and not c["reopenedAt"] for c in closings): return js(409, {"message": "Este mês já está fechado."})
            c = {"id": str(uuid.uuid4()), "period": body["p_period"], "mode": "manual", "closedAt": "2026-11-27T17:10:00Z", "closedBy": me["id"], "reopenedAt": None, "reopenedBy": None, "reopenReason": None}
            closings.append(c)
            for snap in body["p_snapshots"]: snapshots.append({"closingId": c["id"], "employeeId": snap["employeeId"], "report": snap["report"], "createdAt": "x"})
            return js(200, {**c, "snapshots": len(body["p_snapshots"])})
        if table == "reopen_period":
            c = next((c for c in closings if c["period"] == body["p_period"] and not c["reopenedAt"]), None)
            if not is_admin or not c: return js(400, {"message": "Este mês não está fechado."})
            c.update(reopenedAt="2026-11-27T17:12:00Z", reopenedBy=me["id"], reopenReason=body["p_reason"])
            return js(200, c)
        if table == "save_period_snapshots":
            return js(200, {"snapshots": 0})
        if table == "collective_leaves":
            if request.method == "POST":
                if not is_admin: return js(403, {"message": "new row violates row-level security policy"})
                rows = [{**rec, "id": str(uuid.uuid4()), "createdAt": "2026-11-27T17:14:00Z", "createdBy": me["id"], "revokedAt": None, "revokedBy": None, "revokeReason": None} for rec in body]
                leaves.extend(rows); return js(201, rows)
            if request.method == "PATCH":
                lid = q["id"][0][3:]; row = next((l for l in leaves if l["id"] == lid and not l["revokedAt"]), None)
                if not is_admin or not row: return js(200, [])
                row.update(revokedAt="2026-11-27T17:15:00Z", revokedBy=me["id"], revokeReason=body["revokeReason"])
                return js(200, [row])
            return js(200, leaves)
        if table in ("work_schedules", "period_closings", "period_snapshots"):
            if table == "work_schedules" and request.method == "POST":
                if not is_admin: return js(403, {"message": "new row violates row-level security policy"})
                rows = [{**rec, "id": str(uuid.uuid4()), "createdAt": "2026-11-27T17:08:00Z", "createdBy": me["id"]} for rec in body]
                schedules.extend(rows)
                return js(201, rows)
            source = {"work_schedules": schedules, "period_closings": closings, "period_snapshots": snapshots}[table]
            rows = [r for r in source if is_admin or r.get("employeeId", me["id"]) == me["id"]]
            off = int(q.get("offset", ["0"])[0]); lim = int(q.get("limit", ["100000"])[0])
            return js(200, rows[off:off + lim])
        if table == "users":
            rows = [p for p in profiles.values() if is_admin or p["authId"] == aid]
        else:
            if request.method == "POST":
                for rec in body:
                    if not is_admin and (rec["employeeId"] != me["id"] or rec["source"] != "self"):
                        return js(403, {"message": "Colaborador só registra o próprio ponto."})
                    punches.setdefault(rec["id"], {**rec, "receivedAt": "server"})  # ignore-duplicates
                return route.fulfill(status=201, body="", headers={"access-control-allow-origin": "*"})
            if request.method == "PATCH":
                if not is_admin: return js(200, [])
                pid = q["id"][0][3:]; row = punches.get(pid)
                if not row or row["revertedAt"]: return js(200, [])
                row.update(revertReason=body["revertReason"], revertedAt="2026-11-27T17:06:00.000Z", revertedBy=me["id"])
                return js(200, [{"id": pid, "revertedAt": row["revertedAt"], "revertedBy": row["revertedBy"]}])
            rows = [p for p in punches.values() if is_admin or p["employeeId"] == me["id"]]
        for key, vals in q.items():
            for v in vals:
                if key in ("select", "order", "limit", "offset"): continue
                if v.startswith("eq."): rows = [r for r in rows if str(r.get(key)) == v[3:]]
                elif v.startswith("gte."): rows = [r for r in rows if (r.get(key) or "") >= v[4:]]
                elif v.startswith("lt."): rows = [r for r in rows if (r.get(key) or "") < v[3:]]
        rows.sort(key=lambda r: (r.get("timestamp") or "", r["id"]))
        off = int(q.get("offset", ["0"])[0]); lim = int(q.get("limit", ["100000"])[0])
        return js(200, rows[off:off + lim])
    return js(404, {})

errors, checks = [], []
def check(name, cond, detail=""):
    checks.append(("ok  " if cond else "FALHOU  ") + name + ("" if cond else f"  [{detail}]"))

def new_page(b, w=1440, h=900, preset=None):
    ctx = b.new_context(viewport={"width": w, "height": h}, timezone_id="America/Sao_Paulo", locale="pt-BR")
    pg = ctx.new_page()
    pg.clock.set_fixed_time(datetime.datetime(2026, 11, 27, 14, 5, tzinfo=datetime.timezone(datetime.timedelta(hours=-3))))
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("dialog", lambda d: d.accept("Batida duplicada"))
    pg.route("**/*.supabase.co/**", fake)
    pg.route("**/fonts.googleapis.com/**", lambda r: r.fulfill(status=200, content_type="text/css", body=""))
    pg.route("**/fonts.gstatic.com/**", lambda r: r.abort())
    if preset:
        pg.add_init_script(f"for (const [k, v] of Object.entries({json.dumps(preset)})) localStorage.setItem(k, v);")
    pg.goto("http://127.0.0.1:8767/index.html"); pg.wait_for_timeout(800)
    return pg

def login(pg, user, pwd):
    pg.fill("#loginUsername", user); pg.fill("#loginPassword", pwd); pg.click("#loginForm button[type=submit]"); pg.wait_for_timeout(900)

def toast(pg): return pg.text_content("#toast") or ""
def visible(pg, sel): return pg.is_visible(sel)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])

    # 1) Colaboradora: cache antigo com senha é apagado; troca obrigatória de senha.
    legacy = {"inova-ponto-browser-db-v2": json.dumps({"users": [{"username": "maria", "password": "123456"}]}),
              "inova-ponto-browser-session-v2": "maria"}
    pg = new_page(b, preset=legacy)
    pg.evaluate("localStorage.removeItem('x')")
    check("cache v7 com senhas removido ao abrir", pg.evaluate("localStorage.getItem('inova-ponto-browser-db-v2')") is None)
    login(pg, "maria", "errada")
    check("senha errada: mensagem clara", "Login ou senha inválidos" in toast(pg), toast(pg))
    check("senha errada: continua na tela de login", visible(pg, "#loginScreen"))
    login(pg, "MARIA", "123456")
    check("login aceita maiúsculas e vira e-mail técnico", any(e[3] and e[3].get("email") == "maria@ponto.inovasolucoes.app" for e in log if e[1].startswith("/auth/v1/token")))
    check("troca obrigatória: abre Meu perfil", visible(pg, "#profileSection") and visible(pg, "#passwordChangeNotice"))
    check("troca obrigatória: outras seções bloqueadas", pg.is_disabled("[data-section=punchSection]"))
    pg.screenshot(path=f"{OUT}/v8-1-troca-obrigatoria.png", full_page=True)
    pg.evaluate("document.querySelectorAll('#profileForm [minlength]').forEach((el) => el.removeAttribute('minlength'))")
    pg.fill("#profileCurrentPassword", "123456"); pg.fill("#profileNewPassword", "123456"); pg.fill("#profileConfirmPassword", "123456")
    pg.click("#profileForm button[type=submit]"); pg.wait_for_timeout(300)
    check("senha antiga curta não pode ser reaproveitada", "8 caracteres" in toast(pg), toast(pg))
    pg.fill("#profileCurrentPassword", "123456"); pg.fill("#profileNewPassword", "Nova#2026x"); pg.fill("#profileConfirmPassword", "Nova#2026y")
    pg.click("#profileForm button[type=submit]"); pg.wait_for_timeout(300)
    check("confirmação divergente recusada", "não confere" in toast(pg), toast(pg))
    pg.fill("#profileCurrentPassword", "123456"); pg.fill("#profileNewPassword", "MariaNova#2026"); pg.fill("#profileConfirmPassword", "MariaNova#2026")
    pg.click("#profileForm button[type=submit]"); pg.wait_for_timeout(900)
    check("senha trocada no Auth", accounts["maria@ponto.inovasolucoes.app"]["password"] == "MariaNova#2026")
    check("após trocar: navegação liberada", not pg.is_disabled("[data-section=punchSection]") and not visible(pg, "#passwordChangeNotice"))
    badge = pg.text_content("#storageBadge")
    check("RLS: colaboradora só carrega o próprio perfil", badge.startswith("1 usuário(s)"), badge)
    pg.click("[data-section=punchSection]"); pg.wait_for_timeout(200)
    pg.select_option("#punchCompanySelect", "HG Têxtil")
    pg.click(".punch-btn[data-type=lunch_in]"); pg.wait_for_timeout(700)
    post = [e for e in log if e[0] == "POST" and e[1].startswith("/rest/v1/punches")][-1]
    check("batida enviada com token da sessão", post[2]["authorization"].startswith("Bearer tok-"))
    check("batida enviada como inserção idempotente", post[2].get("prefer") == "resolution=ignore-duplicates,return=minimal", post[2].get("prefer"))
    check("chave publicável não é usada como Bearer", "sb_publishable" not in post[2]["authorization"])
    pg.screenshot(path=f"{OUT}/v8-2-meu-ponto.png", full_page=True)
    pg.click("#logoutButton"); pg.wait_for_timeout(500)
    keys = pg.evaluate("Object.keys(localStorage)")
    check("logout apaga sessão e cache do usuário", not any(k.startswith("inova-ponto-auth") or k.startswith("inova-ponto-cache") for k in keys), keys)
    check("logout volta para a entrada", visible(pg, "#loginScreen"))

    # 2) Administrador: cadastro via Edge Function, reversão, fila offline.
    pg = new_page(b)
    login(pg, "admin", "senhaAdmin1")
    check("admin entra direto no painel", visible(pg, "#dashboardSection"))
    check("RLS: admin carrega todos os perfis", pg.text_content("#storageBadge").startswith("3 usuário(s)"))
    pg.click("[data-section=employeesSection]")
    pg.fill("#employeeName", "Joana Lima"); pg.fill("#employeeUsername", "joana")
    pg.fill("#employeePassword", "curta"); pg.fill("#employeeCompanies", "HG Têxtil")
    pg.evaluate("document.querySelector('#employeePassword').removeAttribute('minlength')")
    pg.click("#employeeForm button[type=submit]"); pg.wait_for_timeout(300)
    check("senha curta recusada antes da rede", "8 caracteres" in toast(pg), toast(pg))
    pg.fill("#employeePassword", "JoanaInicial1"); pg.click("#employeeForm button[type=submit]"); pg.wait_for_timeout(900)
    fn = [e for e in log if e[1].startswith("/functions/v1/admin-users")]
    check("cadastro passa pela Edge Function autenticada", fn and fn[-1][2]["authorization"].startswith("Bearer tok-") and fn[-1][3]["action"] == "create")
    check("colaboradora nova aparece na lista", "Joana Lima" in pg.text_content("#employeeList"))
    check("conta criada com troca obrigatória", accounts.get("joana@ponto.inovasolucoes.app", {}).get("app_metadata", {}).get("must_change_password") is True)
    pg.fill("#employeeName", "Outra"); pg.fill("#employeeUsername", "maria"); pg.fill("#employeePassword", "OutraSenha1"); pg.fill("#employeeCompanies", "X")
    pg.click("#employeeForm button[type=submit]"); pg.wait_for_timeout(300)
    check("login duplicado bloqueado", "já está em uso" in toast(pg), toast(pg))
    pg.screenshot(path=f"{OUT}/v8-3-colaboradores.png", full_page=True)

    pg.click("[data-section=adjustmentsSection]")
    pg.select_option("#adjustmentEmployee", "maria"); pg.fill("#adjustmentDate", "2026-11-26")
    pg.click("#adjustmentFilterForm button[type=submit]"); pg.wait_for_timeout(300)
    pg.click("#adjustmentList [data-delete-punch]"); pg.wait_for_timeout(800)
    patch = [e for e in log if e[0] == "PATCH"]
    check("reversão via PATCH só em registro ativo", patch and "revertedAt=is.null" in patch[-1][1])
    check("reversão exibida com autor do servidor", "Revertido em" in pg.text_content("#adjustmentList"))

    offline["on"] = True
    pg.select_option("#manualEmployee", "carlos"); pg.fill("#manualDate", "2026-11-27"); pg.fill("#manualTime", "08:00")
    pg.select_option("#manualPunchType", "clock_in"); pg.select_option("#manualPunchCompany", "HG Têxtil")
    pg.click("#manualPunchForm button[type=submit]"); pg.wait_for_timeout(9000)
    badge = pg.text_content("#storageBadge")
    check("sem rede: batida fica pendente, app segue operando", "1 pendente" in badge, badge)
    queued = pg.evaluate("Object.keys(JSON.parse(localStorage.getItem('inova-ponto-outbox-v3:admin-id-primario')).inserts).length")
    check("pendência gravada na fila do admin", queued == 1)
    offline["on"] = False
    pg.evaluate("window.dispatchEvent(new Event('online'))"); pg.wait_for_timeout(1200)
    check("rede volta: fila esvazia", "pendente" not in pg.text_content("#storageBadge"), pg.text_content("#storageBadge"))
    check("batida offline chegou ao banco", any(r["employeeId"] == "carlos" and r["timestamp"].startswith("2026-11-27T11:00") for r in punches.values()))

    # 3) v8.2: jornada com vigência e fechamento de período.
    pg.click("[data-section=employeesSection]"); pg.click("[data-edit-id=maria]"); pg.wait_for_timeout(200)
    check("edição mostra a vigência da jornada", visible(pg, "#scheduleVigencyRow") and pg.input_value("#employeeValidFrom") == "2026-11-01", pg.input_value("#employeeValidFrom"))
    check("edição mostra o histórico de jornada", "Jornada inicial" in pg.text_content("#scheduleHistory"))
    before = len(schedules)
    pg.fill("#employeeName", "Maria Souza Lima"); pg.click("#employeeForm button[type=submit]"); pg.wait_for_timeout(700)
    check("editar só o nome não cria versão de jornada", len(schedules) == before and "Colaborador atualizado." in toast(pg), (len(schedules), toast(pg)))
    pg.click("[data-edit-id=maria]"); pg.wait_for_timeout(200)
    for i in (1, 2, 3, 4): pg.fill(f"[name=expectedHours{i}]", "8.5")
    pg.fill("#employeeValidFrom", "2026-12-01"); pg.fill("#employeeScheduleReason", "Escala 5x2 (EC 141/2026)")
    pg.click("#employeeForm button[type=submit]"); pg.wait_for_timeout(900)
    new_sched = schedules[-1]
    check("nova jornada gravada com vigência", new_sched["employeeId"] == "maria" and new_sched["validFrom"] == "2026-12-01" and new_sched["expectedHoursWeekly"] == [0,8.5,8.5,8.5,8.5,8,0], new_sched)
    upd = [e for e in log if e[1].startswith("/functions/v1/admin-users")][-1][3]
    check("cadastro não sobrescreve a jornada antiga", "expectedHoursWeekly" not in upd and "workSchedule" not in upd, upd)
    check("aviso de vigência ao salvar", "a partir de 01/12/2026" in toast(pg), toast(pg))
    pg.click("[data-edit-id=maria]"); pg.wait_for_timeout(200)
    check("histórico mostra a jornada agendada", "agendada" in pg.text_content("#scheduleHistory") and "42:00 semanais" in pg.text_content("#scheduleHistory"), pg.text_content("#scheduleHistory"))
    pg.screenshot(path=f"{OUT}/v82-1-jornada.png", full_page=True)
    pg.click("#cancelEditButton")

    pg.click("[data-section=reportsSection]"); pg.wait_for_timeout(200)
    check("painel de fechamento lista outubro aberto", "outubro de 2026" in pg.text_content("#closingList") and "Aberto" in pg.text_content("#closingList"))
    pg.click("[data-close-period='2026-10-01']"); pg.wait_for_timeout(1500)
    rpc = [e for e in log if e[1].startswith("/rest/v1/rpc/close_period")]
    check("fechamento envia retrato de cada colaborador", rpc and rpc[-1][3]["p_period"] == "2026-10-01" and len(rpc[-1][3]["p_snapshots"]) == 3, rpc and len(rpc[-1][3]["p_snapshots"]))
    check("mês aparece como fechado", "Fechado em" in pg.text_content("#closingList"), pg.text_content("#closingList"))
    pg.select_option("#reportEmployee", "carlos"); pg.fill("#reportStartDate", "2026-10-01"); pg.fill("#reportEndDate", "2026-10-31")
    pg.click("#reportForm button[type=submit]"); pg.wait_for_timeout(300)
    check("relatório de mês fechado exibe o selo", "Período fechado" in pg.text_content("#reportSummary"))
    pg.screenshot(path=f"{OUT}/v82-2-fechamento.png", full_page=True)
    pg.click("[data-section=adjustmentsSection]")
    pg.select_option("#manualEmployee", "carlos"); pg.fill("#manualDate", "2026-10-15"); pg.fill("#manualTime", "08:00")
    pg.select_option("#manualPunchType", "clock_in"); pg.select_option("#manualPunchCompany", "HG Têxtil")
    pg.click("#manualPunchForm button[type=submit]"); pg.wait_for_timeout(400)
    check("batida em mês fechado bloqueada com mensagem clara", "10/2026 está fechado" in toast(pg), toast(pg))
    pg.click("[data-section=reportsSection]"); pg.click("[data-reopen-period='2026-10-01']"); pg.wait_for_timeout(1200)
    check("reabertura com motivo", closings[-1]["reopenReason"] == "Batida duplicada" and "Reaberto em" in pg.text_content("#closingList"), pg.text_content("#closingList"))

    # Férias coletivas
    pg.click("[data-section=employeesSection]")
    pg.fill("#leaveStart", "2026-12-19"); pg.fill("#leaveEnd", "2027-01-04"); pg.fill("#leaveDescription", "Recesso de fim de ano")
    pg.click("#leaveForm button[type=submit]"); pg.wait_for_timeout(700)
    check("férias coletivas gravadas", leaves and leaves[-1]["startDate"] == "2026-12-19" and leaves[-1]["endDate"] == "2027-01-04", leaves)
    check("aviso com dias úteis afetados", "dia(s) útil(eis) sem carga prevista" in toast(pg), toast(pg))
    check("lista mostra o período ativo", "19/12/2026 a 04/01/2027" in pg.text_content("#leaveList") and "Ativo" in pg.text_content("#leaveList"))
    pg.fill("#leaveStart", "2026-12-24"); pg.fill("#leaveEnd", "2026-12-26"); pg.click("#leaveForm button[type=submit]"); pg.wait_for_timeout(300)
    check("sobreposição bloqueada antes da rede", "Já existe férias" in toast(pg) and len(leaves) == 1, toast(pg))
    pg.screenshot(path=f"{OUT}/v82-3-ferias.png", full_page=True)
    pg.click("[data-section=reportsSection]")
    pg.select_option("#reportEmployee", "maria"); pg.fill("#reportStartDate", "2026-12-18"); pg.fill("#reportEndDate", "2026-12-23")
    pg.click("#reportForm button[type=submit]"); pg.wait_for_timeout(300)
    table_text = pg.text_content("#reportTable")
    check("relatório marca os dias de férias coletivas", "Férias coletivas (Recesso de fim de ano)" in table_text, table_text[:300])
    pg.click("[data-section=employeesSection]"); pg.click("[data-revoke-leave]"); pg.wait_for_timeout(700)
    check("revogação com motivo", leaves[-1]["revokeReason"] == "Batida duplicada" and "Revogado" in pg.text_content("#leaveList"))

    # 4) Celular: tela de entrada.
    m = new_page(b, 390, 844); m.screenshot(path=f"{OUT}/v8-4-entrada-celular.png")
    b.close()
srv.shutdown()
print("\n".join(checks))
print("erros de página:", errors)
print("RESULTADO:", "OK" if all(c.startswith("ok") for c in checks) and not errors else "FALHAS")
