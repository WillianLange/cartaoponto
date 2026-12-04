-- Jornadas aprovadas em 04/12/2026 (rodar depois da migração v8.2). Idempotente.
-- 1) wlange: escala 5x2 com 42h semanais (8h24 por dia, seg a sex) a partir de 01/12/2026.
-- 2) marioaft (estagiário): sem carga prevista antes da admissão; 6h por dia a partir de 09/11/2026.
--    A versão zerada com data inicial substitui a versão inicial da migração (na mesma data,
--    a mais recente prevalece), assim os dias anteriores à admissão não geram déficit.
insert into public.work_schedules ("employeeId", "validFrom", "expectedHoursWeekly", "workSchedule", reason, "createdBy")
select v."employeeId", v."validFrom", v.hours, v.descricao, v.reason, 'admin-id-primario'
from (values
  ('1166ddb7-1d27-4ac5-9671-89d3e99c91e4', date '2026-12-01', '[0,8.4,8.4,8.4,8.4,8.4,0]'::jsonb, '',
   'Escala 5x2 (EC 141/2026): 42h semanais, 8h24 por dia', 1),
  ('d685bc75-1f49-4e9a-b8f3-04dbb4f6ed20', date '2000-01-01', '[0,0,0,0,0,0,0]'::jsonb, '',
   'Antes da admissão (09/11/2026): sem carga prevista', 2),
  ('d685bc75-1f49-4e9a-b8f3-04dbb4f6ed20', date '2026-11-09', '[0,6,6,6,6,6,0]'::jsonb, 'Seg. a Sex. das 07:30 as 14:30',
   'Admissão em 09/11/2026 (estágio, 6h por dia)', 3)
) as v("employeeId", "validFrom", hours, descricao, reason, ord)
where not exists (
  select 1 from public.work_schedules w
  where w."employeeId" = v."employeeId" and w."validFrom" = v."validFrom" and w."expectedHoursWeekly" = v.hours
)
order by v.ord;
