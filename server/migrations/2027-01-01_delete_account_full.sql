-- Удаление аккаунта стирает всё, что обещает политика: игры, игры по сети, споры, напоминания, Google, пароль.
create or replace function public.delete_account(p_tg bigint)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  delete from game_scores where tg_id = p_tg;
  delete from net_invites where from_id = p_tg or to_id = p_tg;
  delete from net_rooms where host_id = p_tg or guest_id = p_tg;
  delete from net_presence where tg_id = p_tg;
  delete from habit_duels where from_id = p_tg or to_id = p_tg;
  delete from habit_reminders where tg_id = p_tg;
  delete from google_links where tg_id = p_tg;
  delete from user_passwords where tg_id = p_tg;
  delete from user_notes where tg_id = p_tg;
  update food_products set added_by = null where added_by = p_tg;
  update food_products set confirmers = array_remove(confirmers, p_tg) where p_tg = any(confirmers);
  delete from records where tg_id = p_tg;
  delete from sessions where tg_id = p_tg;
  delete from login_codes where tg_id = p_tg;
  delete from pin_resets where tg_id = p_tg;
  delete from action_codes where tg_id = p_tg;
  delete from friends where a = p_tg or b = p_tg;
  delete from friend_requests where from_id = p_tg or to_id = p_tg;
  delete from friend_pokes where from_id = p_tg or to_id = p_tg;
  delete from feed_likes where owner_id = p_tg or from_id = p_tg;
  delete from gifts where from_id = p_tg or to_id = p_tg;
  delete from announce_inbox where tg_id = p_tg;
  delete from feedback where from_id = p_tg;
  delete from promo_fails where tg_id = p_tg;
  delete from promo_uses where tg_id = p_tg;
  delete from pro_subs where tg_id = p_tg;
  delete from users where tg_id = p_tg;
end $function$;

-- Сервер (service_role) вызывает функцию при окончательном удалении; права не было, из-за этого удаление не выполнялось.
grant execute on function public.delete_account(bigint) to service_role;
