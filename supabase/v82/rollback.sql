-- Desfaz a migração v8.2 (jornada com vigência + fechamento de período).
-- ATENÇÃO: apaga o histórico de jornadas e os fechamentos. Antes, publique de
-- volta o frontend v8.1, que não usa essas tabelas. As batidas não são tocadas.
-- A jornada atual (users."expectedHoursWeekly") continua como estava no cadastro.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ponto-fechamento-automatico';
  end if;
end $$;

drop trigger if exists punches_period_lock on public.punches;
drop trigger if exists users_after_insert_schedule on public.users;
drop function if exists public.close_period(date, jsonb);
drop function if exists public.save_period_snapshots(date, jsonb);
drop function if exists public.reopen_period(date, text);
drop function if exists private.auto_close_previous_month();
drop function if exists private.insert_snapshots(uuid, jsonb);
drop table if exists public.collective_leaves;
drop function if exists private.collective_leaves_guard();
drop function if exists private.range_touches_closed(date, date);
drop table if exists public.period_snapshots;
drop table if exists public.period_closings;
drop table if exists public.work_schedules;
drop function if exists private.punches_period_lock();
drop function if exists private.work_schedules_before_insert();
drop function if exists private.users_after_insert_schedule();
drop function if exists private.is_period_closed(date);
drop function if exists private.last_closed_day();
drop function if exists private.today_local();
drop function if exists private.local_date(text);
drop function if exists private.valid_week_hours(jsonb);
