-- v1.1285: VOOB PRO бесплатно у всех — у тех, кто уже есть, и у каждого нового.
-- Все функции (STEPS, voob-badges, voob-extra, voob-feed, Core) считают PRO по pro_subs.until > now(),
-- поэтому достаточно продлить until до 2100 года: функции передеплоить не нужно.
-- Записи о покупках (pro_payments, shop_owned) не трогаются.

-- 1. Продлить PRO всем, у кого он уже есть (282 строки на 14.12.2026)
update public.pro_subs
   set until = '2100-01-01T00:00:00Z', updated_at = now()
 where until is null or until < '2100-01-01T00:00:00Z';

-- 2. Выдать PRO тем, у кого строки нет (1 пользователь на 14.12.2026)
insert into public.pro_subs (tg_id, until, plan, updated_at)
select u.tg_id, '2100-01-01T00:00:00Z', 'free', now()
  from public.users u
 where not exists (select 1 from public.pro_subs s where s.tg_id = u.tg_id);

-- 3. Каждый новый пользователь сразу получает PRO
create or replace function public.voob_pro_for_all()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  begin
    insert into public.pro_subs (tg_id, until, plan, updated_at)
    values (new.tg_id, '2100-01-01T00:00:00Z', 'free', now())
    on conflict (tg_id) do update set until = greatest(public.pro_subs.until, excluded.until), updated_at = now();
  exception when others then
    null; -- выдача PRO не должна мешать регистрации
  end;
  return new;
end $$;

drop trigger if exists trg_pro_for_all on public.users;
create trigger trg_pro_for_all after insert on public.users
  for each row execute function public.voob_pro_for_all();
